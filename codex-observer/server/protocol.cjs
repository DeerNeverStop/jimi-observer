'use strict';

// Standalone Codex caches include this file. The other installers copy it next to their servers.
const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const supported = [modernVersion, ...legacyVersions];
const cacheable = new Set(['server/discover', 'tools/list', 'resources/list', 'resources/templates/list', 'resources/read']);
const protocolKey = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesKey = 'io.modelcontextprotocol/clientCapabilities';

// MCP 2026-07-28 uses per-request metadata, including on a first tools/call.
// Never carry a modern request's metadata or cache policy over to another caller.
function createProtocol(serverInfo, capabilities) {
  return function request({id, method, params}) {
    const meta = params?._meta;
    const version = meta?.[protocolKey];
    const modern = version === modernVersion;
    function reply(value) {
      if (!modern) return {jsonrpc: '2.0', id, result: value};
      const result = {...value, resultType: 'complete',
        _meta: {...value._meta, 'io.modelcontextprotocol/serverInfo': serverInfo}};
      // Only static catalogs and bundled UI resources. Never cache a quota or tool response.
      if (cacheable.has(method)) Object.assign(result, {ttlMs: 300000, cacheScope: 'private'});
      return {jsonrpc: '2.0', id, result};
    }
    function fail(code, message, data) {
      const error = {code, message};
      if (data !== undefined) error.data = data;
      return {jsonrpc: '2.0', id, error};
    }
    let response;
    if (version !== undefined || method === 'server/discover' || meta?.[capabilitiesKey] !== undefined) {
      const caps = meta?.[capabilitiesKey];
      if (typeof version !== 'string' || !version) response = fail(-32602, 'Expected protocol version');
      else if (!modern) response = fail(-32022, 'Unsupported protocol version', {supported, requested: version});
      else if (!caps || typeof caps !== 'object' || Array.isArray(caps)) response = fail(-32602, 'Expected client capabilities');
      else if (method === 'server/discover') response = reply({supportedVersions: supported, capabilities});
      else if (method === 'initialize' || method === 'ping') response = fail(-32601, 'Method not found');
    } else if (method === 'initialize') {
      const version = params?.protocolVersion;
      const protocolVersion = legacyVersions.includes(version) ? version : legacyVersions[0];
      response = reply({protocolVersion, capabilities, serverInfo});
    } else if (method === 'ping') response = reply({});
    return {modern, response, reply, fail};
  };
}

module.exports = {createProtocol};
