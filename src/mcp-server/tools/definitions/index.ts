/**
 * @fileoverview Barrel collecting all tool definitions into `allToolDefinitions`
 * for `createApp()`.
 * @module mcp-server/tools/definitions/index
 */

import { getDesignationTool } from './get-designation.tool.js';
import { getEntityTool } from './get-entity.tool.js';
import { listDesignationsTool } from './list-designations.tool.js';
import { listSourcesTool } from './list-sources.tool.js';
import { resolveEntityTool } from './resolve-entity.tool.js';
import { screenIdentifierTool } from './screen-identifier.tool.js';
import { screenNameTool } from './screen-name.tool.js';
import { traceOwnershipTool } from './trace-ownership.tool.js';

export const allToolDefinitions = [
  screenNameTool,
  screenIdentifierTool,
  getDesignationTool,
  listDesignationsTool,
  listSourcesTool,
  resolveEntityTool,
  getEntityTool,
  traceOwnershipTool,
];

export {
  getDesignationTool,
  getEntityTool,
  listDesignationsTool,
  listSourcesTool,
  resolveEntityTool,
  screenIdentifierTool,
  screenNameTool,
  traceOwnershipTool,
};
