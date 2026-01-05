/*
 * Copyright 2025 Jason Dillon
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Bun Process Management
 * 
 * Provides utilities for running bun commands, including the ability
 * to use a compiled binary as a bun runtime via BUN_BE_BUN=1.
 * 
 * Inspired by OpenCode's packages/opencode/src/bun/index.ts
 */

import { spawn, type SpawnOptions } from 'bun';
import { createLogger } from './logging';

const log = createLogger('bun-proc');

export interface BunRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  quiet?: boolean;
}

export interface BunRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Get the path to use as the bun executable
 * 
 * Returns process.execPath which:
 * - In development: /path/to/bun
 * - In compiled binary: /path/to/cmdo (which IS bun)
 */
export function bunPath(): string {
  return process.execPath;
}

/**
 * Run a bun command
 * 
 * Uses BUN_BE_BUN=1 to ensure compiled binaries act as bun runtime.
 * 
 * @param cmd - Command and arguments (e.g., ['add', 'cowsay'])
 * @param options - Spawn options
 * @returns Promise with exit code, stdout, stderr
 * @throws Error if command fails (non-zero exit)
 */
export async function bunRun(cmd: string[], options: BunRunOptions = {}): Promise<BunRunResult> {
  const bunExe = bunPath();
  const fullCmd = [bunExe, ...cmd];
  
  log.debug({ cmd: fullCmd, cwd: options.cwd }, 'Running bun command');
  
  const proc = spawn(fullCmd, {
    cwd: options.cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      ...options.env,
      // Critical: Makes compiled binary act as bun runtime
      BUN_BE_BUN: '1',
    },
  });
  
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  
  log.debug({ exitCode, stdout: stdout.slice(0, 200), stderr: stderr.slice(0, 200) }, 'Bun command complete');
  
  if (exitCode !== 0 && !options.quiet) {
    throw new Error(`Bun command failed with exit code ${exitCode}: ${cmd.join(' ')}\n${stderr}`);
  }
  
  return { exitCode, stdout, stderr };
}

/**
 * Run `bun add` to install a package
 * 
 * @param pkg - Package to install (e.g., 'cowsay' or 'cowsay@1.0.0')
 * @param options - Additional options
 */
export async function bunAdd(pkg: string, options: BunRunOptions & { exact?: boolean } = {}): Promise<BunRunResult> {
  const cmd = ['add', pkg];
  if (options.exact) {
    cmd.push('--exact');
  }
  return bunRun(cmd, options);
}

/**
 * Run `bun install` to install dependencies from package.json
 * 
 * @param options - Additional options
 */
export async function bunInstall(options: BunRunOptions = {}): Promise<BunRunResult> {
  return bunRun(['install'], options);
}
