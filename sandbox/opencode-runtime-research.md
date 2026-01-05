# OpenCode Runtime Architecture Research

**Date**: 2025-01-03
**Purpose**: Document how OpenCode achieves "global install + per-project dependencies" pattern

---

## Overview

OpenCode is a CLI tool that:
- Installs globally (npm, brew, curl)
- Loads plugins/commands from multiple directories
- Each directory can have its own `node_modules/`
- No symlink tricks needed

This document explains the key architectural patterns that make this work.

---

## Compiled Bun Binary

### How It's Built

OpenCode uses Bun's compile feature to create standalone executables:

```typescript
// packages/opencode/script/build.ts:125-149
await Bun.build({
  compile: {
    target: "bun-darwin-arm64",  // platform-specific
    outfile: `dist/${name}/bin/opencode`,
  },
  entrypoints: ["./src/index.ts"],
  // ...
})
```

This produces a single binary that embeds:
- The Bun runtime
- All of OpenCode's code
- Static assets

### The Launcher Script

The `bin/opencode` file distributed via npm is just a Node.js launcher:

```javascript
// packages/opencode/bin/opencode
#!/usr/bin/env node

// Finds platform-specific binary in node_modules
const base = "opencode-" + platform + "-" + arch
const binary = path.join(modules, entry, "bin", "opencode")

// Spawns the real binary
childProcess.spawnSync(resolved, process.argv.slice(2), { stdio: "inherit" })
```

### Self-Referential Bun

The compiled binary IS a Bun runtime. When OpenCode needs to run `bun add`:

```typescript
// packages/opencode/src/bun/index.ts:51-53
export function which() {
  return process.execPath  // Returns path to the compiled OpenCode binary
}

// Line 19-27: Uses itself to run bun commands
const result = Bun.spawn([which(), ...cmd], {
  env: {
    ...process.env,
    BUN_BE_BUN: "1",  // CRITICAL: Makes compiled binary act as bun runtime
  },
})
```

**Key insight**: Users don't need Bun installed. The OpenCode binary IS Bun.

### The `BUN_BE_BUN` Environment Variable

**Critical discovery**: When a Bun-compiled binary spawns itself, it will try to run the embedded program again (infinite loop). Setting `BUN_BE_BUN=1` tells Bun "act like the bun CLI, not like the compiled program."

Without `BUN_BE_BUN=1`:
```bash
./compiled-binary --version  # Hangs - tries to run embedded program
```

With `BUN_BE_BUN=1`:
```bash
BUN_BE_BUN=1 ./compiled-binary --version  # Returns "1.3.5" - acts as bun
```

This is how OpenCode uses itself to run `bun add`, `bun install`, etc.

**Verified experimentally** in `tmp/compile-test/` - a compiled binary can:
1. Use `process.execPath` to get its own path
2. Spawn itself with `BUN_BE_BUN=1` to run bun commands
3. Successfully execute `bun add` to install packages

---

## Per-Directory Dependencies

### Directory Scanning

OpenCode walks up the directory tree looking for `.opencode/` directories:

```typescript
// packages/opencode/src/config/config.ts:71-87
const directories = [
  Global.Path.config,                    // ~/.config/opencode
  ...(await Array.fromAsync(
    Filesystem.up({
      targets: [".opencode"],            // Walk up from cwd
      start: Instance.directory,
      stop: Instance.worktree,
    }),
  )),
  // ~/.opencode if exists
]
```

### Auto-Install per Directory

For each config directory, dependencies are auto-installed:

```typescript
// packages/opencode/src/config/config.ts:164-187
async function installDependencies(dir: string) {
  if (Installation.isLocal()) return  // Skip in dev mode

  const pkg = path.join(dir, "package.json")

  // Auto-create package.json if missing
  if (!(await Bun.file(pkg).exists())) {
    await Bun.write(pkg, "{}")
  }

  // Auto-create .gitignore
  const gitignore = path.join(dir, ".gitignore")
  if (!hasGitIgnore) {
    await Bun.write(gitignore, [
      "node_modules",
      "package.json", 
      "bun.lock",
      ".gitignore"
    ].join("\n"))
  }

  // Always install the plugin SDK
  await BunProc.run(
    ["add", "@opencode-ai/plugin@" + Installation.VERSION, "--exact"],
    { cwd: dir }
  )

  // Install user dependencies
  await BunProc.run(["install"], { cwd: dir })
}
```

### Why No Symlinks Needed

When Bun imports a file, it resolves dependencies relative to that file's location:

```
.opencode/
├── package.json          # { "dependencies": { "cowsay": "^1.0.0" } }
├── node_modules/
│   └── cowsay/
└── plugin/
    └── my-plugin.ts      # import cowsay from 'cowsay' → resolves to ../node_modules/cowsay
```

The file `.opencode/plugin/my-plugin.ts` naturally finds `cowsay` in `.opencode/node_modules/` because that's Bun's standard module resolution.

---

## Dependency Locations

| Location | Purpose | Contents |
|----------|---------|----------|
| `~/.config/opencode/node_modules/` | Global user plugins | `@opencode-ai/plugin` + user deps |
| `~/.cache/opencode/node_modules/` | NPM plugin cache | Version-locked npm plugins |
| `~/.local/share/opencode/bin/node_modules/` | Runtime tools | LSP servers, etc. |
| `.opencode/node_modules/` | Project plugins | `@opencode-ai/plugin` + project deps |

### XDG Base Directories

OpenCode follows the XDG specification:

```typescript
// packages/opencode/src/global/index.ts:8-11
const data = path.join(xdgData!, "opencode")     // ~/.local/share/opencode
const cache = path.join(xdgCache!, "opencode")   // ~/.cache/opencode
const config = path.join(xdgConfig!, "opencode") // ~/.config/opencode
const state = path.join(xdgState!, "opencode")   // ~/.local/state/opencode
```

---

## Plugin Loading

### Discovery

Plugins are discovered via glob patterns in each config directory:

```typescript
// packages/opencode/src/config/config.ts:299-312
const PLUGIN_GLOB = new Bun.Glob("{plugin,plugins}/*.{ts,js}")

async function loadPlugin(dir: string) {
  const plugins: string[] = []
  for await (const item of PLUGIN_GLOB.scan({
    cwd: dir,
    absolute: true,
  })) {
    plugins.push(pathToFileURL(item).href)  // file:// URL
  }
  return plugins
}
```

### Loading

Plugins are dynamically imported:

```typescript
// packages/opencode/src/plugin/index.ts:36-53
for (let plugin of plugins) {
  if (!plugin.startsWith("file://")) {
    // NPM package - install to cache
    plugin = await BunProc.install(pkg, version)
  }
  const mod = await import(plugin)
  // Initialize plugin...
}
```

---

## NPM Plugin Cache

For plugins specified as npm packages (not local files):

```typescript
// packages/opencode/src/bun/index.ts:63-129
export async function install(pkg: string, version = "latest") {
  const mod = path.join(Global.Path.cache, "node_modules", pkg)
  
  // Check if already installed at this version
  const pkgjson = Bun.file(path.join(Global.Path.cache, "package.json"))
  if (parsed.dependencies[pkg] === version) return mod
  
  // Install to central cache
  await BunProc.run([
    "add", "--force", "--exact",
    "--cwd", Global.Path.cache,
    pkg + "@" + version,
  ])
  
  return mod  // Return path for import()
}
```

This provides:
- Version tracking in `~/.cache/opencode/package.json`
- Deduplication across projects
- Fast subsequent loads (skip install if version matches)

---

## Key Patterns for CommanDO

### What CommanDO Can Adopt

1. **Per-directory `node_modules/`**: Each `.commando/` gets its own dependencies
2. **Auto-managed `package.json`**: Create if missing, add SDK automatically
3. **Auto `.gitignore`**: Exclude generated files from version control
4. **Direct file imports**: Load `.commando/*.ts` directly, not through symlinks
5. **Self-as-runtime**: If CommanDO compiles with Bun, it can use itself for `bun add`

### What's Different

| OpenCode | CommanDO (Current) |
|----------|-------------------|
| Compiled Bun binary | Runs via `bun` command |
| XDG directories | `~/.commando/` |
| Multiple config dirs merged | Single project config |
| Symlink-free | Uses symlink hack |

---

## References

- `packages/opencode/src/config/config.ts` - Config loading and dependency installation
- `packages/opencode/src/bun/index.ts` - Bun process management and npm cache
- `packages/opencode/src/plugin/index.ts` - Plugin loading
- `packages/opencode/src/global/index.ts` - XDG path definitions
- `packages/opencode/script/build.ts` - Compiled binary build process
