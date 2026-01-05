# OpenCode-Style Plugin System for CommanDO

**Date**: 2025-01-04  
**Status**: Ready for review  
**Branch**: `feature/per-project-deps`

---

## Overview

Adopt OpenCode's architecture pattern for CommanDO:

1. **Compiled binary** - Single executable bundles CommanDO + Bun runtime
2. **Per-directory plugins** - Each `.commando/` has its own `node_modules/`
3. **User-global + project** - `~/.commando/` for user commands, `.commando/` for project commands
4. **No npm publishing** - Private ecosystem using git refs

---

## Target Architecture

```
~/.commando/                      # User-global plugins
├── config.yml                    # User's modules, settings
├── package.json                  # User's dependencies
├── node_modules/
│   ├── some-shared-tool/
│   └── @planet57/commando/       # SDK via git ref
└── my-global-cmd.ts

project/.commando/                # Project-specific plugins
├── config.yml                    # Project modules, settings
├── package.json                  # Project dependencies (auto-managed)
├── .gitignore                    # Excludes node_modules, bun.lock
├── node_modules/
│   ├── lodash/
│   └── @planet57/commando/       # SDK (symlink in dev, git ref in compiled)
└── my-project-cmd.ts
```

### Key Principles

| Aspect | Approach |
|--------|----------|
| **Config format** | `config.yml` for modules/settings, `package.json` for dependencies |
| **SDK distribution** | Git refs (private), no npm publishing |
| **Plugin priority** | Project > User-global (project overrides) |
| **First run** | Auto-install dependencies, "just works" |

---

## Compiled Binary

CommanDO compiles to a standalone executable using Bun's compile feature:

```bash
bun build --compile --outfile build/cmdo lib/cli.ts
```

The binary:
- **IS the Bun runtime** - No separate Bun installation needed
- **Self-invokes with `BUN_BE_BUN=1`** - Can run `bun add`, `bun install` using itself
- **Embeds all CommanDO code** - Single ~66MB file

### Self-as-Runtime

```typescript
// The compiled binary can use itself to run bun commands
const proc = Bun.spawn([process.execPath, 'add', 'cowsay'], {
  env: { ...process.env, BUN_BE_BUN: '1' }
});
```

---

## SDK Resolution

How project commands get `@planet57/commando`:

| Mode | SDK Source |
|------|------------|
| Dev (source) | Symlink to repo root |
| Dev (packaged) | Symlink to dev-home |
| Compiled (release) | `github:jdillon/commando#v2.1.0` |
| Compiled (branch) | `github:jdillon/commando#main` |

### Version Detection

Build-time `version.json` determines git ref:

```json
{
  "version": "2.1.0",
  "branch": "main",
  "tag": "v2.1.0",
  "dirty": false
}
```

```typescript
function getSdkGitRef(): string {
  if (versionInfo.tag) {
    return `github:jdillon/commando#${versionInfo.tag}`;
  }
  return `github:jdillon/commando#${versionInfo.branch}`;
}
```

---

## Module Loading

### Priority Order

1. **Project modules** (`.commando/config.yml` → `modules:`)
2. **User-global modules** (`~/.commando/config.yml` → `modules:`)

Project modules with the same group name override user-global.

### Dependency Resolution

Modules resolve dependencies from their local `node_modules/`:

```
.commando/
├── node_modules/
│   └── cowsay/
└── moo.ts          # import cowsay from 'cowsay' → resolves locally
```

---

## Implementation Plan

### Phase 1: Module Resolution (Project-Local)

**Goal**: Dependencies resolve from `commandoDir/node_modules`

```typescript
// lib/module-resolver.ts - Line 67
// BEFORE:
const nodeModules = getNodeModulesPath();  // ~/.commando/node_modules

// AFTER:
const nodeModules = join(commandoDir, 'node_modules');
```

### Phase 2: SDK Git Refs

**Goal**: Compiled binary installs SDK via git ref

```typescript
// lib/project-deps.ts
async function ensureCommandoSdkFromGit(commandoDir: string): Promise<void> {
  const gitRef = getSdkGitRef();  // github:jdillon/commando#v2.1.0
  await bunAdd(gitRef, { cwd: commandoDir });
}
```

### Phase 3: User-Global Config

**Goal**: Load `~/.commando/config.yml` and merge with project

```typescript
// lib/config-resolver.ts
async function loadUserGlobalConfig(): Promise<Partial<CommandoConfig>> {
  const configPath = join(homedir(), '.commando', 'config.yml');
  if (!existsSync(configPath)) return {};
  // Load with cosmiconfig...
}

// Merge order: defaults → user-global → project
```

```typescript
// lib/core.ts - initialize()
// 1. Load user-global modules
// 2. Load project modules (override by group name)
```

### Phase 4: Remove Legacy Code

**Delete**:
- `lib/module-symlink.ts`
- `lib/auto-install.ts`

**Simplify**:
- `lib/commando-home.ts` - Remove shared deps logic, keep path utilities

### Phase 5: Update Tests & Examples

- Update test fixtures to use per-project `node_modules/`
- Update `examples/deps/` to use `package.json` for deps
- Ensure `bun test` passes

### Phase 6: Install Scripts

Update `bin/install.sh` to set up user-global structure:

```bash
mkdir -p ~/.commando
cat > ~/.commando/package.json << 'EOF'
{
  "private": true,
  "type": "module",
  "dependencies": {}
}
EOF
```

---

## Files to Change

### Core Changes

| File | Action | Description |
|------|--------|-------------|
| `lib/module-resolver.ts` | Modify | Resolve from `commandoDir/node_modules` |
| `lib/project-deps.ts` | Modify | Use git ref for SDK |
| `lib/config-resolver.ts` | Modify | Load user-global config |
| `lib/core.ts` | Modify | Merge user-global + project modules |
| `lib/types.ts` | Modify | Add `userConfigDir` |
| `lib/version.ts` | Modify | Add `tag` field for git ref resolution |

### Remove

| File | Reason |
|------|--------|
| `lib/module-symlink.ts` | Legacy symlink hack |
| `lib/auto-install.ts` | Legacy restart-based install |

### Simplify

| File | Action |
|------|--------|
| `lib/commando-home.ts` | Remove shared deps logic |

### Scripts & Tests

| File | Action |
|------|--------|
| `bin/install.sh` | Update for new structure |
| `bin/cmdo-dev` | Review (may need updates) |
| `tests/install.test.ts` | Update expectations |
| `tests/fixtures/` | Update to new pattern |
| `examples/deps/` | Move deps to package.json |

---

## Testing Strategy

### Dev Mode (No Binary Needed)

```bash
# Direct source
bun run lib/cli.ts --root examples/basic basic greet

# Packaged dev
./bin/cmdo-dev --root examples/basic basic greet

# Test suite
bun test
```

### Compiled Mode (Integration)

```bash
# Build
bun build --compile --outfile build/cmdo lib/cli.ts

# Test
./build/cmdo --root examples/basic basic greet
```

### Test Matrix

| Scenario | Dev | Packaged | Compiled |
|----------|-----|----------|----------|
| Project with local modules | ✓ | ✓ | ✓ |
| Project with dependencies | ✓ | ✓ | ✓ |
| User-global modules | ✓ | ✓ | ✓ |
| Project overrides user-global | ✓ | ✓ | ✓ |
| SDK import in commands | ✓ | ✓ | ✓ |

---

## Verification Checklist

- [ ] `bun test` passes
- [ ] `examples/basic` works in dev mode
- [ ] `examples/deps` works with local `node_modules/`
- [ ] User-global config loads from `~/.commando/config.yml`
- [ ] Project modules override user-global
- [ ] Compiled binary installs SDK via git ref
- [ ] `bin/cmdo-dev` still works
- [ ] `bin/install.sh` sets up new structure
- [ ] No references to removed files

---

## Deferred

### Offline Mode

Not in scope. Future enhancement: `config.offline: true` to skip network operations.

### Multi-Directory Merge

OpenCode merges all `.opencode/` dirs walking up the tree. CommanDO uses nearest-only for now.

---

## References

- `sandbox/opencode-runtime-research.md` - How OpenCode implements this pattern
- OpenCode source: `packages/opencode/src/config/config.ts`
