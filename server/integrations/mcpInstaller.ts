import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  McpInfoResult,
  McpInstallResult,
  McpInstallTarget,
} from '../../src/types/clipper.ts';
import { getDataDir } from '../paths.ts';

interface ResolvedMcpRuntime {
  mcpServerPath: string;
  bundleExists: boolean;
  useNodeBundle: boolean;
  command: string;
  args: string[];
  dataDir: string;
}

function resolveMcpRuntime(): ResolvedMcpRuntime {
  const dataDir = getDataDir();
  const envMcp = process.env.WHOP_CLIPPER_MCP_PATH?.trim();
  const repoDistMcp = path.join(process.cwd(), 'dist-electron', 'mcp-server.cjs');
  const dataDirMcp = path.join(dataDir, 'mcp-server.cjs');
  const devTsMcp = path.join(process.cwd(), 'mcp', 'server.ts');

  let mcpServerPath = repoDistMcp;
  if (envMcp && fs.existsSync(envMcp)) {
    mcpServerPath = envMcp;
  } else if (fs.existsSync(dataDirMcp)) {
    mcpServerPath = dataDirMcp;
  } else if (fs.existsSync(repoDistMcp)) {
    mcpServerPath = repoDistMcp;
  } else if (fs.existsSync(devTsMcp)) {
    mcpServerPath = devTsMcp;
  }

  const useNodeBundle = mcpServerPath.endsWith('.cjs');
  const bundleExists = fs.existsSync(mcpServerPath);
  const command = useNodeBundle ? 'node' : 'npx';
  const args = useNodeBundle ? [mcpServerPath] : ['tsx', mcpServerPath];

  return {
    mcpServerPath,
    bundleExists,
    useNodeBundle,
    command,
    args,
    dataDir,
  };
}

export function getClaudeDesktopConfigPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'Claude', 'claude_desktop_config.json');
}

export function getCursorConfigPath(): string {
  return path.join(os.homedir(), '.cursor', 'mcp.json');
}

export function getMcpConnectionInfo(): McpInfoResult {
  const runtime = resolveMcpRuntime();
  const claudeDesktopConfigPath = getClaudeDesktopConfigPath();
  const cursorConfigPath = getCursorConfigPath();

  const jsonServerEntry = {
    mcpServers: {
      'whop-clipper': {
        command: runtime.command,
        args: runtime.args,
        env: {
          WHOP_CLIPPER_DATA_DIR: runtime.dataDir,
        },
      },
    },
  };

  const jsonSnippet = JSON.stringify(jsonServerEntry, null, 2);

  const hermesArgsYaml = runtime.args.map((arg) => `        - ${JSON.stringify(arg)}`).join('\n');
  const hermesSnippet = [
    'mcp_servers:',
    '  whop_clipper:',
    `    command: ${JSON.stringify(runtime.command)}`,
    '    args:',
    hermesArgsYaml,
    '    env:',
    `      WHOP_CLIPPER_DATA_DIR: ${JSON.stringify(runtime.dataDir)}`,
    '    enabled: true',
  ].join('\n');

  const codexSnippet = [
    '[mcp_servers.whop-clipper]',
    `command = ${JSON.stringify(runtime.command)}`,
    `args = ${JSON.stringify(runtime.args)}`,
    '',
    '[mcp_servers.whop-clipper.env]',
    `WHOP_CLIPPER_DATA_DIR = ${JSON.stringify(runtime.dataDir)}`,
  ].join('\n');

  const ollmcpCommand = `${runtime.command} ${runtime.args.map((a) => JSON.stringify(a)).join(' ')}`;

  return {
    mcpServerPath: runtime.mcpServerPath,
    bundleExists: runtime.bundleExists,
    useNodeBundle: runtime.useNodeBundle,
    dataDir: runtime.dataDir,
    claudeDesktopConfigPath,
    cursorConfigPath,
    claudeDesktopSnippet: jsonSnippet,
    cursorSnippet: jsonSnippet,
    hermesSnippet,
    codexSnippet,
    ollmcpCommand,
  };
}

export function installMcpClientConfig(target: McpInstallTarget): McpInstallResult {
  if (target !== 'claude-desktop' && target !== 'cursor') {
    throw new Error('Unsupported MCP install target. Choose Claude Desktop or Cursor.');
  }

  const runtime = resolveMcpRuntime();
  const configPath = target === 'claude-desktop' ? getClaudeDesktopConfigPath() : getCursorConfigPath();
  const parentDir = path.dirname(configPath);

  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  let parsedConfig: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    const existingRaw = fs.readFileSync(configPath, 'utf8').trim();
    if (existingRaw.length > 0) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(existingRaw);
      } catch {
        throw new Error(
          `Existing config file at ${configPath} contains invalid JSON. Fix or back it up before installing automatically.`
        );
      }
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error(`Existing config file at ${configPath} is not a JSON object.`);
      }
      parsedConfig = decoded as Record<string, unknown>;
    }
  }

  const existingServers =
    parsedConfig.mcpServers &&
    typeof parsedConfig.mcpServers === 'object' &&
    !Array.isArray(parsedConfig.mcpServers)
      ? { ...(parsedConfig.mcpServers as Record<string, unknown>) }
      : {};

  existingServers['whop-clipper'] = {
    command: runtime.command,
    args: runtime.args,
    env: {
      WHOP_CLIPPER_DATA_DIR: runtime.dataDir,
    },
  };

  parsedConfig.mcpServers = existingServers;

  fs.writeFileSync(configPath, `${JSON.stringify(parsedConfig, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const label = target === 'claude-desktop' ? 'Claude Desktop' : 'Cursor';
  return {
    ok: true,
    target,
    configPath,
    mcpServerPath: runtime.mcpServerPath,
    notes: `Saved "whop-clipper" MCP config to ${label} (${configPath}). Restart ${label} once so it loads Whop Clipper's 8 tools.`,
  };
}
