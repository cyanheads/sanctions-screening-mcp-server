/**
 * @fileoverview Runs the `mirror` commands as an installed package runs them: a
 * separate process on the server entry point, from a working directory of its own.
 * Every upstream URL defaults to a closed loopback port, so a run that names no
 * stand-in fails instead of reaching a live source.
 *
 * The subprocess runs the TypeScript entry point under Bun on every test lane.
 * @module tests/integration/_mirror-command
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resetServerConfig } from '@/config/server-config.js';
import {
  buildScreeningService,
  type ScreeningService,
} from '@/services/screening/screening-service.js';
import { archiveBodies, changeFileXml, TORNADO_CASH } from '../services/_change-files.js';
import { cslDocument } from '../services/_csl-fixture.js';
import { DOCUMENT_FEEDS, documentEnv } from '../services/_documents/all.js';
import type { Body } from '../services/_gleif-publication.js';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const BUN = process.versions.bun === undefined ? 'bun' : process.execPath;
const CLOSED = 'http://127.0.0.1:9';

/** One-record list documents by stand-in path, each with the variable that points at it. */
const LISTS: Record<string, { body: string; env: string }> = {
  '/sdn.xml': {
    env: 'OFAC_SDN_URL',
    body: '<?xml version="1.0"?><sdnList><sdnEntry><uid>SDN-1</uid><firstName>Alder</firstName><lastName>Quill</lastName><sdnType>Individual</sdnType></sdnEntry></sdnList>',
  },
  '/cons.xml': {
    env: 'OFAC_CONSOLIDATED_URL',
    body: '<?xml version="1.0"?><sdnList><sdnEntry><uid>CONS-1</uid><firstName>Cedar</firstName><lastName>Wren</lastName><sdnType>Individual</sdnType></sdnEntry></sdnList>',
  },
  '/eu.xml': {
    env: 'EU_FSF_URL',
    body: '<?xml version="1.0"?><export><sanctionEntity logicalId="EU-1"><subjectType code="person"/><nameAlias wholeName="Dahlia Finch" strong="true"/></sanctionEntity></export>',
  },
  '/uk.xml': {
    env: 'UK_SANCTIONS_URL',
    body: '<?xml version="1.0"?><Designations><Designation><UniqueID>UK-1</UniqueID><IndividualEntityShip>Individual</IndividualEntityShip><Names><Name><Name6>Fern Lark</Name6><NameType>Primary Name</NameType></Name></Names></Designation></Designations>',
  },
  '/un.xml': {
    env: 'UN_SC_URL',
    body: '<?xml version="1.0"?><CONSOLIDATED_LIST><INDIVIDUALS><INDIVIDUAL><DATAID>UN-1</DATAID><FIRST_NAME>Hazel</FIRST_NAME><SECOND_NAME>Crane</SECOND_NAME></INDIVIDUAL></INDIVIDUALS></CONSOLIDATED_LIST>',
  },
  '/csl.json': { env: 'CSL_URL', body: cslDocument() },
};

/** The documents a stand-in serves, by path: each list, and OFAC's change archive with one removal in it. */
export const LIST_BODIES: Record<string, Body> = {
  ...Object.fromEntries(Object.entries(LISTS).map(([path, { body }]) => [path, body])),
  ...Object.fromEntries(DOCUMENT_FEEDS),
  ...archiveBodies(632, changeFileXml('2025-03-21', TORNADO_CASH)),
};

/** The environment that points every upstream at `base`. */
export function sourceEnv(base: string): Record<string, string> {
  return {
    GLEIF_GOLDEN_COPY_BASE_URL: base,
    OFAC_CHANGES_URL: `${base}/changes`,
    ...documentEnv(base),
    ...Object.fromEntries(Object.entries(LISTS).map(([path, { env }]) => [env, `${base}${path}`])),
  };
}

/** A finished run. */
export interface MirrorRun {
  code: number | null;
  stderr: string;
  stdout: string;
}

/**
 * Start `mirror …args` in `cwd`. `env` is laid over a bare environment whose home is
 * `cwd`; `NODE_ENV` is set because Vitest's `test` turns the framework's stderr log off.
 */
export function startMirror(
  args: string[],
  { cwd, env = {} }: { cwd: string; env?: Record<string, string> },
): { child: ChildProcess; done: Promise<MirrorRun> } {
  const child = spawn(BUN, [ENTRY, 'mirror', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      LOGS_DIR: `${cwd}/logs`,
      MCP_LOG_LEVEL: 'info',
      NODE_ENV: 'production',
      ...sourceEnv(CLOSED),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<MirrorRun>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stderr, stdout }));
  });
  return { child, done };
}

/** Run `mirror …args` to its end. */
export function runMirror(
  args: string[],
  options: { cwd: string; env?: Record<string, string> },
): Promise<MirrorRun> {
  return startMirror(args, options).done;
}

/** Open a scratch mirror in this process for one read or write, then close it and restore env. */
export async function withMirror<T>(
  mirrorPath: string,
  use: (service: ScreeningService) => Promise<T>,
): Promise<T> {
  process.env.SANCTIONS_MIRROR_PATH = mirrorPath;
  resetServerConfig();
  const service = buildScreeningService();
  try {
    return await use(service);
  } finally {
    await service.close();
    delete process.env.SANCTIONS_MIRROR_PATH;
    resetServerConfig();
  }
}
