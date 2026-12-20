import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { execSync, exec, execFileSync } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import os from "os";
import express from "express";
import cors from "cors";
import { fileURLToPath } from "url";
import Anthropic from "@anthropic-ai/sdk";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const server = new Server(
  { name: "enhanced-mcp-server", version: "1.0.0" },
  {
    capabilities: {
      tools: {},
      resources: {},
      prompts: {}
    }
  }
);

// HTTP Dashboard Server
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// Debug: Log paths
console.error(`[INFO] __dirname: ${__dirname}`);
console.error(`[INFO] pages path: ${path.join(__dirname, 'pages')}`);

// Serve pages folder - when requesting /pages/git.html, serve pages/git.html
app.use('/pages', express.static(path.join(__dirname, 'pages')));
// Serve root static files (dashboard.html, etc.)
// `index: false` disables the auto-index lookup so that requests like
// `/promo/` fall through to our explicit route handler (which templates
// the OG meta tags) instead of being auto-served by the static middleware.
app.use(express.static(__dirname, { index: false }));

// Utility functions
const logger = {
  info: (msg, data) => console.error(`[INFO] ${msg}`, data ? JSON.stringify(data, null, 2) : ''),
  error: (msg, error) => console.error(`[ERROR] ${msg}`, error?.message || error),
  debug: (msg, data) => process.env.DEBUG && console.error(`[DEBUG] ${msg}`, data ? JSON.stringify(data, null, 2) : '')
};

// ─────────────────────────────────────────────────────────────────────
// MCP Activity Tracker
// In-memory ring buffer + counters that surface MCP-vs-REST tool
// activity to the dashboard. Capped to ~500 events; per-tool counters
// live in two windows (last hour, last 24h). Survives only the current
// process lifetime (matches the existing in-memory analytics path).
// ─────────────────────────────────────────────────────────────────────
const MCP_RING_CAP = 500;
const TOOL_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;  // counter retention
const mcpActivity = {
  events: [],                  // newest at end (display ring, capped)
  nextId: 1,
  clientInfo: null,            // { name, version } from MCP initialize
  initializedAt: null,         // ms epoch when client first handshook
  lastSeenAt: null,            // ms epoch of most recent MCP message
  connected: false,            // flips false on transport close
  totals: { mcp: 0, rest: 0, errors: 0 },
  // Per-tool timestamp queues (oldest first) for accurate windowed counts
  // independent of the display ring's 500-event cap.
  toolHistory: new Map(),
};
function mcpPushToolHistory(tool, ts) {
  if (!tool) return;
  let q = mcpActivity.toolHistory.get(tool);
  if (!q) { q = []; mcpActivity.toolHistory.set(tool, q); }
  q.push(ts);
  // Prune entries outside the longest supported window.
  const cutoff = ts - TOOL_HISTORY_WINDOW_MS;
  let drop = 0;
  while (drop < q.length && q[drop] < cutoff) drop++;
  if (drop) q.splice(0, drop);
  if (q.length === 0) mcpActivity.toolHistory.delete(tool);
}
function mcpRecord(ev) {
  const now = Date.now();
  const event = {
    id: mcpActivity.nextId++,
    ts: now,
    source: ev.source,                       // "mcp" | "rest"
    method: ev.method || null,               // "tools/call", "tools/list", "initialize", "rest/execute"
    tool: ev.tool || null,
    durationMs: ev.durationMs ?? null,
    success: ev.success !== false,
    error: ev.error || null,
  };
  mcpActivity.events.push(event);
  if (mcpActivity.events.length > MCP_RING_CAP) {
    mcpActivity.events.splice(0, mcpActivity.events.length - MCP_RING_CAP);
  }
  if (event.source === 'mcp') {
    mcpActivity.lastSeenAt = now;
    mcpActivity.totals.mcp++;
    if (event.method === 'tools/call') mcpPushToolHistory(event.tool, now);
  } else if (event.source === 'rest') {
    mcpActivity.totals.rest++;
  }
  if (!event.success) mcpActivity.totals.errors++;
  return event;
}
function mcpComputeStatus() {
  // CONNECTED: the transport reports an active client (set true on
  //   `oninitialized`, false on `onclose`).
  // IDLE: a client has handshook at least once but is no longer connected.
  // NEVER: no MCP client has ever connected since this process started.
  if (mcpActivity.connected) return 'CONNECTED';
  if (mcpActivity.initializedAt) return 'IDLE';
  return 'NEVER';
}
function mcpTopTools(windowMs) {
  const cutoff = Date.now() - windowMs;
  const out = [];
  for (const [tool, q] of mcpActivity.toolHistory) {
    // q is sorted ascending; binary-search-ish lower bound for cutoff
    let lo = 0, hi = q.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (q[mid] < cutoff) lo = mid + 1; else hi = mid;
    }
    const count = q.length - lo;
    if (count > 0) out.push({ tool, count });
  }
  out.sort((a, b) => b.count - a.count);
  return out;
}

const safeExec = (command, options = {}) => {
  try {
    const result = execSync(command, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 10, // 10MB buffer
      ...options
    });
    return { success: true, output: result.toString().trim() };
  } catch (error) {
    return { success: false, error: error.message, output: error.stdout || '' };
  }
};

// Run a binary with an argv array. No shell is ever spawned, so
// argument values (paths, patterns, search terms) cannot break out
// into command syntax. Use this for every tool that takes user input;
// safeExec above is only for fixed, hard-coded command strings.
const safeExecFile = (file, args, options = {}) => {
  try {
    const result = execFileSync(file, args, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 10, // 10MB buffer
      ...options
    });
    return { success: true, output: result.toString().trim() };
  } catch (error) {
    return { success: false, error: error.message, output: (error.stdout || '').toString().trim() };
  }
};

// Coerce a user-supplied count/length to a bounded integer. Anything
// non-numeric (e.g. "6; id #") falls back instead of reaching a command.
const clampInt = (v, fallback, min, max) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// JS replacement for `| grep -v a | grep -v b | head -N` pipelines.
const filterLines = (output, exclude = [], limit = Infinity) =>
  (output || '').split('\n').filter(l => l && !exclude.some(x => l.includes(x))).slice(0, limit).join('\n');

const asyncExec = (command, options = {}) => {
  return new Promise((resolve) => {
    exec(command, {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 10,
      ...options
    }, (error, stdout, stderr) => {
      if (error) {
        resolve({ success: false, error: error.message, output: stdout || stderr || '' });
      } else {
        resolve({ success: true, output: stdout.trim() });
      }
    });
  });
};

const formatBytes = (bytes) => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

// Tool execution function (shared between MCP and HTTP)
const executeTool = async (name, args = {}) => {
  try {
    logger.debug(`Tool called: ${name}`, args);

    switch (name) {
      // Git Operations
      case "git_status":
        const gitStatus = safeExec("git status --porcelain");
        return {
          success: true,
          output: gitStatus.success ?
            (gitStatus.output || "Working directory clean") :
            `Error: ${gitStatus.error}`
        };

      case "git_log":
        const { count = 10 } = args || {};
        const gitLog = safeExecFile("git", ["log", "--oneline", `-${clampInt(count, 10, 1, 1000)}`]);
        return {
          success: true,
          output: gitLog.success ? gitLog.output : `Error: ${gitLog.error}`
        };

      case "git_diff":
        const { file = "", staged = false } = args || {};
        const diffArgs = ["diff", ...(staged ? ["--staged"] : []), ...(file ? ["--", String(file)] : [])];
        const gitDiff = safeExecFile("git", diffArgs);
        return {
          success: true,
          output: gitDiff.success ?
            (gitDiff.output || "No changes") :
            `Error: ${gitDiff.error}`
        };

      case "git_branch":
        const gitBranch = safeExec("git branch -v");
        return {
          success: true,
          output: gitBranch.success ? gitBranch.output : `Error: ${gitBranch.error}`
        };

      // File System Operations
      case "list_files":
        const { directory = ".", pattern = "*", hidden = false } = args || {};
        try {
          const files = await fs.readdir(path.resolve(directory), { withFileTypes: true });
          const filteredFiles = files
            .filter(file => hidden || !file.name.startsWith('.'))
            .map(file => ({
              name: file.name,
              type: file.isDirectory() ? 'directory' : 'file',
              path: path.join(directory, file.name)
            }));

          return {
            success: true,
            output: JSON.stringify(filteredFiles, null, 2)
          };
        } catch (error) {
          return {
            success: false,
            error: `Error listing files: ${error.message}`
          };
        }

      case "read_file":
        const { filepath } = args || {};
        if (!filepath) {
          return { success: false, error: "filepath is required" };
        }
        try {
          const content = await fs.readFile(path.resolve(filepath), 'utf8');
          return {
            success: true,
            output: content
          };
        } catch (error) {
          return {
            success: false,
            error: `Error reading file: ${error.message}`
          };
        }

      case "write_file":
        const { filepath: writePath, content: fileContent } = args || {};
        if (!writePath || fileContent === undefined) {
          return { success: false, error: "filepath and content are required" };
        }
        try {
          await fs.writeFile(path.resolve(writePath), fileContent, 'utf8');
          return {
            success: true,
            output: `File written successfully: ${writePath}`
          };
        } catch (error) {
          return {
            success: false,
            error: `Error writing file: ${error.message}`
          };
        }

      case "create_directory":
        const { dirpath, recursive = true } = args || {};
        if (!dirpath) {
          return { success: false, error: "dirpath is required" };
        }
        try {
          await fs.mkdir(path.resolve(dirpath), { recursive });
          return {
            success: true,
            output: `Directory created: ${dirpath}`
          };
        } catch (error) {
          return {
            success: false,
            error: `Error creating directory: ${error.message}`
          };
        }

      // Process Operations
      case "run_command":
        const { command, async: isAsync = false } = args || {};
        if (!command) {
          return { success: false, error: "command is required" };
        }

        if (isAsync) {
          const result = await asyncExec(command);
          return {
            success: result.success,
            output: result.success ? result.output : result.error,
            error: result.success ? undefined : result.error
          };
        } else {
          const result = safeExec(command);
          return {
            success: result.success,
            output: result.success ? result.output : result.error,
            error: result.success ? undefined : result.error
          };
        }

      case "system_info":
        const sysInfo = {
          platform: os.platform(),
          arch: os.arch(),
          cpus: os.cpus().length,
          memory: {
            total: Math.round(os.totalmem() / 1024 / 1024 / 1024 * 100) / 100,
            free: Math.round(os.freemem() / 1024 / 1024 / 1024 * 100) / 100
          },
          uptime: Math.round(os.uptime() / 60),
          hostname: os.hostname(),
          user: os.userInfo().username
        };
        return {
          success: true,
          output: JSON.stringify(sysInfo, null, 2)
        };

      // Data Processing
      case "parse_json":
        const { jsonString } = args || {};
        if (!jsonString) {
          return { success: false, error: "jsonString is required" };
        }
        try {
          const parsed = JSON.parse(jsonString);
          return {
            success: true,
            output: JSON.stringify(parsed, null, 2)
          };
        } catch (error) {
          return {
            success: false,
            error: `JSON parsing error: ${error.message}`
          };
        }

      case "format_json":
        const { jsonString: formatString, indent = 2 } = args || {};
        if (!formatString) {
          return { success: false, error: "jsonString is required" };
        }
        try {
          const parsed = JSON.parse(formatString);
          return {
            success: true,
            output: JSON.stringify(parsed, null, indent)
          };
        } catch (error) {
          return {
            success: false,
            error: `JSON formatting error: ${error.message}`
          };
        }

      case "search_files":
        const { query, searchDir = ".", fileExtensions = [] } = args || {};
        if (!query) {
          return { success: false, error: "query is required" };
        }

        const exts = Array.isArray(fileExtensions) ? fileExtensions.filter(e => /^[A-Za-z0-9]+$/.test(String(e))) : [];
        const grepArgs = ["-r", ...exts.map(e => `--include=*.${e}`), "-e", String(query), "--", String(searchDir)];
        const result = safeExecFile("grep", grepArgs);
        return {
          success: true,
          output: result.success ?
            (result.output || "No matches found") :
            `Search error: ${result.error}`
        };

      // HTTP Client
      case "fetch_url": {
        const { url: fUrl, method: fMethod = "GET", body: fBody = "", headers: fHeaders = {} } = args || {};
        if (!fUrl) return { success: false, error: "url is required" };
        try {
          const opts = { method: fMethod, headers: fHeaders, signal: AbortSignal.timeout(15000) };
          if (fBody && fMethod !== "GET" && fMethod !== "HEAD") opts.body = fBody;
          const resp = await fetch(fUrl, opts);
          const text = await resp.text();
          const headersObj = {};
          resp.headers.forEach((v, k) => { headersObj[k] = v; });
          return {
            success: true,
            output: `${fMethod} ${fUrl}\nHTTP ${resp.status} ${resp.statusText}\n${'─'.repeat(50)}\n` +
              `Headers: ${JSON.stringify(headersObj, null, 2)}\n${'─'.repeat(50)}\n` +
              `Body:\n${text.substring(0, 4000)}${text.length > 4000 ? '\n[truncated]' : ''}`
          };
        } catch (e) {
          return { success: false, error: `Request failed: ${e.message}` };
        }
      }

      // Environment variables
      case "env_list": {
        const { filter: envFilter = "" } = args || {};
        const entries = Object.entries(process.env)
          .sort(([a], [b]) => a.localeCompare(b))
          .filter(([k]) => !envFilter || k.toLowerCase().includes(envFilter.toLowerCase()))
          .map(([k, v]) => `${k}=${v.length > 100 ? v.substring(0, 100) + '...' : v}`);
        return { success: true, output: `${entries.length} environment variables${envFilter ? ` matching "${envFilter}"` : ''}:\n\n${entries.join('\n')}` };
      }

      // File operations (proper Node.js implementations)
      case "file_stats": {
        const { filepath: sfp } = args || {};
        if (!sfp) return { success: false, error: "filepath is required" };
        try {
          const stat = await fs.stat(path.resolve(sfp));
          return {
            success: true,
            output: JSON.stringify({
              path: sfp,
              size: stat.size,
              sizeFormatted: formatBytes(stat.size),
              created: stat.birthtime.toISOString(),
              modified: stat.mtime.toISOString(),
              accessed: stat.atime.toISOString(),
              isFile: stat.isFile(),
              isDirectory: stat.isDirectory(),
              permissions: '0' + (stat.mode & 0o777).toString(8)
            }, null, 2)
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }

      case "delete_file": {
        const { filepath: dfp, recursive: dfr = false } = args || {};
        if (!dfp) return { success: false, error: "filepath is required" };
        try {
          await fs.rm(path.resolve(dfp), { recursive: dfr });
          return { success: true, output: `Deleted: ${dfp}` };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }

      case "move_file": {
        const { source: mfsrc, destination: mfdst } = args || {};
        if (!mfsrc || !mfdst) return { success: false, error: "source and destination required" };
        try {
          await fs.rename(path.resolve(mfsrc), path.resolve(mfdst));
          return { success: true, output: `Moved: ${mfsrc} → ${mfdst}` };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }

      case "copy_file": {
        const { source: cfsrc, destination: cfdst } = args || {};
        if (!cfsrc || !cfdst) return { success: false, error: "source and destination required" };
        try {
          await fs.copyFile(path.resolve(cfsrc), path.resolve(cfdst));
          return { success: true, output: `Copied: ${cfsrc} → ${cfdst}` };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }

      case "find_files": {
        const { pattern: ffpat, directory: ffdir = ".", maxdepth: ffmax = 5 } = args || {};
        if (!ffpat) return { success: false, error: "pattern is required" };
        const ff = safeExecFile("find", [String(ffdir), "-maxdepth", String(clampInt(ffmax, 5, 0, 32)), "-name", String(ffpat)]);
        return { success: true, output: filterLines(ff.output, [], 100) || "No files found matching pattern" };
      }

      // System info tools
      case "node_info": {
        const nvout = safeExec("npm -v 2>/dev/null");
        return {
          success: true,
          output: JSON.stringify({
            nodeVersion: process.version,
            npmVersion: nvout.success ? nvout.output.trim() : "unknown",
            platform: process.platform,
            arch: process.arch,
            pid: process.pid,
            uptime: Math.round(process.uptime()) + "s",
            memoryUsage: {
              rss: formatBytes(process.memoryUsage().rss),
              heapUsed: formatBytes(process.memoryUsage().heapUsed),
              heapTotal: formatBytes(process.memoryUsage().heapTotal),
              external: formatBytes(process.memoryUsage().external)
            },
            nodeVersions: process.versions
          }, null, 2)
        };
      }

      case "disk_usage": {
        const df = safeExec("df -h 2>/dev/null");
        return { success: true, output: df.output || df.error || "Disk info unavailable" };
      }

      case "cpu_load": {
        const loadavg = os.loadavg();
        const cpuCount = os.cpus().length;
        const cpuModel = os.cpus()[0]?.model?.trim() || "Unknown";
        return {
          success: true,
          output: `CPU Model: ${cpuModel}\nCores: ${cpuCount}\nLoad Average: ${loadavg[0].toFixed(2)} (1m)  ${loadavg[1].toFixed(2)} (5m)  ${loadavg[2].toFixed(2)} (15m)\nEstimated Usage: ${Math.min(100, (loadavg[0] / cpuCount * 100)).toFixed(1)}%`
        };
      }

      case "npm_list": {
        const nl = safeExec("npm list --depth=0 2>/dev/null");
        return { success: true, output: nl.output || nl.error || "npm list unavailable" };
      }

      case "npm_audit": {
        const na = safeExec("npm audit 2>/dev/null");
        return { success: true, output: na.output || na.error || "npm audit unavailable" };
      }

      case "memory_detail": {
        const memTotal = os.totalmem();
        const memFree = os.freemem();
        const memUsed = memTotal - memFree;
        const procMem = process.memoryUsage();
        return {
          success: true,
          output: JSON.stringify({
            system: {
              total: formatBytes(memTotal),
              used: formatBytes(memUsed),
              free: formatBytes(memFree),
              usagePercent: (memUsed / memTotal * 100).toFixed(1) + '%'
            },
            process: {
              rss: formatBytes(procMem.rss),
              heapTotal: formatBytes(procMem.heapTotal),
              heapUsed: formatBytes(procMem.heapUsed),
              external: formatBytes(procMem.external)
            }
          }, null, 2)
        };
      }

      // ─── SECURITY TOOLS ────────────────────────────────────────────────

      case "security_audit": {
        const { directory: saDir = "." } = args || {};
        let report = `╔══════════════════════════════╗\n║   SECURITY AUDIT REPORT      ║\n╚══════════════════════════════╝\n\n`;

        // Open ports from /proc/net/tcp
        try {
          const tcp = await fs.readFile('/proc/net/tcp', 'utf8');
          const listenLines = tcp.split('\n').slice(1).filter(l => l.trim());
          const listeningPorts = [];
          listenLines.forEach(line => {
            const parts = line.trim().split(/\s+/);
            if (parts[3] === '0A') { // LISTEN state
              const portHex = parts[1].split(':')[1];
              listeningPorts.push(parseInt(portHex, 16));
            }
          });
          report += `🔌 LISTENING PORTS: ${listeningPorts.sort((a,b) => a-b).join(', ') || 'None detected'}\n\n`;
        } catch (e) {
          report += `🔌 LISTENING PORTS: Unable to read /proc/net/tcp\n\n`;
        }

        // World-writable files in project
        const _saDir = (saDir && saDir !== 'null') ? saDir : '.';
        const ww = safeExecFile("find", [String(_saDir), "-maxdepth", "4", "-perm", "/o+w", "-type", "f"]);
        report += `⚠️  WORLD-WRITABLE FILES:\n${filterLines(ww.output, ['node_modules', '.git'], 20) || '✅ None found'}\n\n`;

        // Sensitive file patterns
        const sfNames = ['.env', '*.pem', '*.key', 'id_rsa', '*.secret', 'credentials.*'];
        const sfArgs = [String(_saDir), "-maxdepth", "5", "(", ...sfNames.flatMap((n, i) => [...(i ? ["-o"] : []), "-name", n]), ")"];
        const sf = safeExecFile("find", sfArgs);
        report += `🔑 SENSITIVE FILES:\n${filterLines(sf.output, ['node_modules'], 20) || '✅ None found'}\n\n`;

        // Git history for secrets
        const gs = safeExec(`git log -p --all 2>/dev/null | grep -iE '(password|secret|token|api.?key|private.?key)\\s*[=:]' | head -5`);
        report += `🔐 GIT SECRET PATTERNS:\n${gs.output || '✅ No obvious secrets in git history'}\n\n`;

        // npm audit summary
        const na = safeExec("npm audit --json 2>/dev/null");
        if (na.success && na.output) {
          try {
            const ad = JSON.parse(na.output);
            const meta = ad.metadata?.vulnerabilities || {};
            const counts = Object.entries(meta).filter(([,v]) => v > 0).map(([k,v]) => `${k}: ${v}`).join(', ');
            report += `📦 NPM VULNERABILITIES: ${counts || '✅ None found'}\n\n`;
          } catch (e) {
            report += `📦 NPM VULNERABILITIES: ${na.output.substring(0, 200)}\n\n`;
          }
        } else {
          report += `📦 NPM VULNERABILITIES: audit check unavailable\n\n`;
        }

        // File permissions on server.js and dashboard.html
        const perms = safeExec(`ls -la server.js dashboard.html package.json 2>/dev/null`);
        report += `📋 KEY FILE PERMISSIONS:\n${perms.output || 'N/A'}`;

        return { success: true, output: report };
      }

      case "http_headers_check": {
        const { url: hhUrl = `http://localhost:${PORT}` } = args || {};
        try {
          const resp = await fetch(hhUrl, { method: 'GET', signal: AbortSignal.timeout(10000) });
          const secHeaders = [
            'strict-transport-security',
            'content-security-policy',
            'x-content-type-options',
            'x-frame-options',
            'x-xss-protection',
            'referrer-policy',
            'permissions-policy',
            'cache-control',
            'x-powered-by',
            'server',
          ];
          let score = 0;
          const protective = ['strict-transport-security','content-security-policy','x-content-type-options','x-frame-options','referrer-policy'];
          let report = `HTTP Security Header Analysis\n`;
          report += `URL: ${hhUrl}\nHTTP ${resp.status} ${resp.statusText}\n${'─'.repeat(55)}\n`;
          for (const h of secHeaders) {
            const val = resp.headers.get(h);
            const isProtective = protective.includes(h);
            const present = !!val;
            if (isProtective && present) score++;
            const icon = isProtective ? (present ? '✅' : '❌') : 'ℹ️ ';
            report += `${icon} ${h}: ${val || 'NOT SET'}\n`;
          }
          report += `${'─'.repeat(55)}\nSecurity Score: ${score}/${protective.length} protective headers present`;
          if (score === protective.length) report += ' ✅ EXCELLENT';
          else if (score >= 3) report += ' ⚠️  GOOD';
          else report += ' ❌ NEEDS IMPROVEMENT';
          return { success: true, output: report };
        } catch (e) {
          return { success: false, error: `Request failed: ${e.message}` };
        }
      }

      case "ssl_check": {
        const { hostname: sslHost } = args || {};
        if (!sslHost) return { success: false, error: "hostname is required" };
        const clean = String(sslHost).replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
        // Hostname only: letters, digits, dots, hyphens; no leading dash/dot.
        // Anything else (spaces, ;, $, quotes) is rejected, never shelled.
        if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(clean) || clean.includes('..')) {
          return { success: false, error: `Invalid hostname: ${sslHost}` };
        }
        const sClient = safeExecFile("openssl", ["s_client", "-connect", `${clean}:443`, "-servername", clean], { input: "" });
        const r = sClient.output
          ? safeExecFile("openssl", ["x509", "-noout", "-subject", "-issuer", "-dates", "-fingerprint", "-sha256"], { input: sClient.output })
          : { success: false, output: "" };
        if (r.success && r.output) {
          const lines = r.output.split('\n');
          const notAfter = lines.find(l => l.includes('notAfter'));
          let expiry = '';
          if (notAfter) {
            const dateStr = notAfter.split('=')[1]?.trim();
            if (dateStr) {
              const exp = new Date(dateStr);
              const daysLeft = Math.floor((exp - Date.now()) / 86400000);
              expiry = `\nDays Until Expiry: ${daysLeft} ${daysLeft < 30 ? '⚠️ EXPIRING SOON' : daysLeft < 0 ? '❌ EXPIRED' : '✅'}`;
            }
          }
          return { success: true, output: `SSL Certificate: ${clean}\n${'─'.repeat(50)}\n${r.output}${expiry}` };
        }
        const curl = safeExecFile("curl", ["-vI", "--", `https://${clean}`]);
        const curlLines = `${curl.output || ''}\n${curl.error || ''}`.split('\n')
          .filter(l => /(SSL|TLS|expire|issuer|subject|certificate|verify)/.test(l)).slice(0, 15).join('\n');
        return { success: true, output: curlLines || `SSL check for ${clean} returned no output — may be HTTP only` };
      }

      case "scan_sensitive_files": {
        const { directory: ssDir = "." } = args || {};
        const patterns = ['.env', '.env.local', '.env.production', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa', 'id_dsa', 'id_ecdsa', '*.secret', 'secrets.*', 'credentials.*', '*.token', 'private_key*', '.netrc', '.htpasswd', 'shadow', 'passwd'];
        const findArgs = [String(ssDir), "-maxdepth", "8", "(", ...patterns.flatMap((n, i) => [...(i ? ["-o"] : []), "-name", n]), ")"];
        const found = filterLines(safeExecFile("find", findArgs).output, ['node_modules', '.git'], 50);
        // Also check for high-entropy strings patterns (base64-like tokens)
        const tokenScan = filterLines(
          safeExecFile("grep", ["-rE", "[a-zA-Z0-9+/]{40,}={0,2}", "--include=*.json", "--include=*.env", "--include=*.config*", "--", String(ssDir)]).output,
          ['node_modules', '.git'], 10);
        let out = `Sensitive File Scan in: ${ssDir}\n${'─'.repeat(50)}\n`;
        out += found ? `⚠️  FILES FOUND:\n${found}\n` : `✅ No sensitive files found\n`;
        out += `\n📝 HIGH-ENTROPY TOKEN PATTERNS:\n${tokenScan || '✅ None detected'}`;
        return { success: true, output: out };
      }

      case "git_secrets_scan": {
        const history = safeExec("git log --oneline -20 2>/dev/null");
        const secrets = safeExec(`git log -p --all 2>/dev/null | grep -nE '(password|passwd|secret|token|api.?key|private.?key|auth.?key)\\s*[=:].+' | head -30`);
        const largeFiles = safeExec("git log --all --diff-filter=A --summary 2>/dev/null | grep -E '^\\s+[0-9]+ file' | head -10");
        let out = `=== GIT SECRETS SCAN ===\n\n`;
        out += `COMMIT HISTORY (last 20):\n${history.output || 'No git history'}\n\n`;
        out += `POTENTIAL SECRET PATTERNS IN COMMITS:\n${secrets.output || '✅ No obvious secret patterns found in git history'}\n\n`;
        out += `LARGE FILE ADDITIONS:\n${largeFiles.output || '✅ No unusually large file additions found'}`;
        return { success: true, output: out };
      }

      case "cve_check": {
        const r = safeExec("npm audit --json 2>/dev/null");
        if (r.success && r.output) {
          try {
            const ad = JSON.parse(r.output);
            const vulns = ad.vulnerabilities || {};
            const meta = ad.metadata || {};
            let report = `╔══════════════════════╗\n║   CVE/VULN REPORT    ║\n╚══════════════════════╝\n\n`;
            const metaVulns = meta.vulnerabilities || {};
            report += `SUMMARY:\n`;
            report += `  Total packages: ${meta.totalDependencies || Object.keys(vulns).length}\n`;
            for (const [sev, count] of Object.entries(metaVulns)) {
              if (count > 0) {
                const icon = sev === 'critical' ? '🔴' : sev === 'high' ? '🟠' : sev === 'moderate' ? '🟡' : '🟢';
                report += `  ${icon} ${sev.toUpperCase()}: ${count}\n`;
              }
            }
            report += `\nAFFECTED PACKAGES:\n`;
            const entries = Object.entries(vulns).slice(0, 20);
            if (entries.length === 0) {
              report += `✅ No known vulnerabilities found\n`;
            } else {
              entries.forEach(([pkg, info]) => {
                const sev = info.severity || 'unknown';
                const icon = sev === 'critical' ? '🔴' : sev === 'high' ? '🟠' : sev === 'moderate' ? '🟡' : '🟢';
                const via = Array.isArray(info.via) ? info.via.map(v => typeof v === 'string' ? v : (v.title || v.cwe || '')).filter(Boolean).join(', ') : '';
                report += `${icon} ${pkg} (${sev})${via ? ': ' + via : ''}\n`;
              });
              if (Object.keys(vulns).length > 20) report += `... and ${Object.keys(vulns).length - 20} more\n`;
            }
            return { success: true, output: report };
          } catch (e) {
            return { success: true, output: `npm audit (raw):\n${r.output.substring(0, 3000)}` };
          }
        }
        return { success: true, output: "npm audit: " + (r.output || r.error || "unavailable — run npm install first") };
      }

      // ─── FORENSICS TOOLS ───────────────────────────────────────────────

      case "open_ports": {
        try {
          const tcp = await fs.readFile('/proc/net/tcp', 'utf8');
          const tcp6 = await fs.readFile('/proc/net/tcp6', 'utf8').catch(() => '');
          const parsePort = (hexAddr) => parseInt(hexAddr.split(':')[1], 16);
          const states = { '0A': 'LISTEN', '01': 'ESTABLISHED', '06': 'TIME_WAIT', '0B': 'CLOSE_WAIT' };
          const parse = (content, label) => {
            return content.split('\n').slice(1).filter(l => l.trim()).map(line => {
              const p = line.trim().split(/\s+/);
              return { port: parsePort(p[1]), remPort: parsePort(p[2]), state: states[p[3]] || p[3], label };
            }).filter(r => r.port > 0);
          };
          const all = [...parse(tcp, 'IPv4'), ...parse(tcp6, 'IPv6')];
          const listening = all.filter(r => r.state === 'LISTEN');
          const established = all.filter(r => r.state === 'ESTABLISHED');
          let out = `LISTENING PORTS (${listening.length}):\n`;
          const uniquePorts = [...new Set(listening.map(r => r.port))].sort((a,b) => a-b);
          uniquePorts.forEach(port => out += `  ● ${port}/tcp\n`);
          out += `\nESTABLISHED CONNECTIONS (${established.length}):\n`;
          established.slice(0, 20).forEach(r => out += `  ↔ Local:${r.port} ↔ Remote:${r.remPort}\n`);
          if (established.length > 20) out += `  ... and ${established.length - 20} more\n`;
          return { success: true, output: out };
        } catch (e) {
          return { success: false, error: `Could not read network state: ${e.message}` };
        }
      }

      case "file_checksum": {
        const { filepath: fcPath } = args || {};
        if (!fcPath) return { success: false, error: "filepath is required" };
        const algos = [['MD5', 'md5sum'], ['SHA1', 'sha1sum'], ['SHA256', 'sha256sum'], ['SHA512', 'sha512sum']];
        let out = `File Integrity Report: ${fcPath}\n${'─'.repeat(50)}\n`;
        for (const [algo, bin] of algos) {
          const r = safeExecFile(bin, ["--", String(fcPath)]);
          const hash = r.success ? r.output.split(' ')[0] : 'N/A';
          out += `${algo.padEnd(6)}: ${hash}\n`;
        }
        // Also get file size and modification time
        const stat = await fs.stat(path.resolve(fcPath)).catch(() => null);
        if (stat) {
          out += `${'─'.repeat(50)}\nSize    : ${formatBytes(stat.size)} (${stat.size} bytes)\nModified: ${stat.mtime.toISOString()}\nCreated : ${stat.birthtime.toISOString()}`;
        }
        return { success: true, output: out };
      }

      case "file_strings": {
        const { filepath: fsPath, minLength: fsMin = 6 } = args || {};
        if (!fsPath) return { success: false, error: "filepath is required" };
        const min = clampInt(fsMin, 6, 1, 64);
        const r = safeExecFile("strings", ["-n", String(min), "--", String(fsPath)]);
        const typeR = safeExecFile("file", ["--", String(fsPath)]);
        const head = filterLines(r.output, [], 100);
        return {
          success: true,
          output: `File: ${fsPath}\nType: ${typeR.output || 'unknown'}\n${'─'.repeat(50)}\nPrintable Strings (min length ${min}):\n${head || 'No printable strings found'}`
        };
      }

      case "file_hexdump": {
        const { filepath: fhPath, bytes: fhBytes = 256 } = args || {};
        if (!fhPath) return { success: false, error: "filepath is required" };
        const bytes = clampInt(fhBytes, 256, 1, 1048576);
        const r = safeExecFile("od", ["-A", "x", "-t", "x1z", "-N", String(bytes), "--", String(fhPath)]);
        return { success: true, output: `Hex dump: ${fhPath} (first ${bytes} bytes)\n${'─'.repeat(50)}\n${r.output || 'Hex dump unavailable'}` };
      }

      case "file_type": {
        const { filepath: ftPath } = args || {};
        if (!ftPath) return { success: false, error: "filepath is required" };
        const r1 = safeExecFile("file", ["--", String(ftPath)]);
        const r2 = safeExecFile("file", ["-b", "--mime-type", "--", String(ftPath)]);
        const combined = [r1.output, r2.output].filter(Boolean).join('\n');
        return { success: true, output: combined || r1.error || "file command unavailable" };
      }

      case "recent_files": {
        const { directory: rfDir = ".", days: rfDays = 1 } = args || {};
        const days = clampInt(rfDays, 1, 0, 3650);
        const r = safeExecFile("find", [String(rfDir), "-maxdepth", "6", "-mtime", `-${days}`, "-type", "f"]);
        const files = filterLines(r.output, ['node_modules', '.git']).split('\n').filter(Boolean).sort().slice(0, 60);
        if (files.length) {
          const withTimes = [];
          for (const f of files.slice(0, 40)) {
            const st = await fs.stat(f).catch(() => null);
            withTimes.push(st ? `${st.mtime.toISOString()}  ${f}` : f);
          }
          return {
            success: true,
            output: `Files modified in last ${days} day(s) in ${rfDir}:\n${'─'.repeat(50)}\n${withTimes.join('\n')}`
          };
        }
        return { success: true, output: `✅ No files modified in last ${days} day(s) in ${rfDir}` };
      }

      case "network_connections": {
        try {
          const tcp = await fs.readFile('/proc/net/tcp', 'utf8');
          const parseHexIP = (hex) => hex.match(/.{2}/g).reverse().map(b => parseInt(b, 16)).join('.');
          const parseEntry = (line) => {
            const p = line.trim().split(/\s+/);
            if (p.length < 4) return null;
            const [lhex, lport] = p[1].split(':');
            const [rhex, rport] = p[2].split(':');
            const stateMap = { '01':'ESTABLISHED','02':'SYN_SENT','03':'SYN_RECV','04':'FIN_WAIT1','05':'FIN_WAIT2','06':'TIME_WAIT','07':'CLOSE','08':'CLOSE_WAIT','09':'LAST_ACK','0A':'LISTEN','0B':'CLOSING' };
            return {
              local: `${parseHexIP(lhex)}:${parseInt(lport, 16)}`,
              remote: `${parseHexIP(rhex)}:${parseInt(rport, 16)}`,
              state: stateMap[p[3]] || p[3]
            };
          };
          const entries = tcp.split('\n').slice(1).filter(l => l.trim()).map(parseEntry).filter(Boolean);
          const grouped = {};
          entries.forEach(e => { (grouped[e.state] = grouped[e.state] || []).push(e); });
          let out = `Network Connections (IPv4/TCP)\n${'─'.repeat(55)}\n`;
          for (const [state, conns] of Object.entries(grouped)) {
            out += `\n[${state}] (${conns.length})\n`;
            conns.slice(0, 10).forEach(c => out += `  ${c.local.padEnd(25)} → ${c.remote}\n`);
            if (conns.length > 10) out += `  ... and ${conns.length - 10} more\n`;
          }
          return { success: true, output: out };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }

      case "process_forensics": {
        const pid = process.pid;
        const cmdline = safeExec(`cat /proc/${pid}/cmdline 2>/dev/null | tr '\\0' ' '`);
        const status = safeExec(`cat /proc/${pid}/status 2>/dev/null | head -25`);
        const fdCount = safeExec(`ls /proc/${pid}/fd 2>/dev/null | wc -l`);
        const maps = safeExec(`cat /proc/${pid}/maps 2>/dev/null | grep -v '00000000' | head -20`);
        const env = safeExec(`cat /proc/${pid}/environ 2>/dev/null | tr '\\0' '\\n' | grep -iE '(PORT|NODE|PATH|HOME)' | head -10`);
        let out = `=== PROCESS FORENSICS: PID ${pid} ===\n\n`;
        out += `Command: ${cmdline.output || 'N/A'}\n`;
        out += `Open File Descriptors: ${fdCount.output || 'N/A'}\n\n`;
        out += `=== PROCESS STATUS ===\n${status.output || 'N/A'}\n\n`;
        out += `=== ENVIRONMENT VARS (KEY) ===\n${env.output || 'N/A'}\n\n`;
        out += `=== MEMORY MAP (top 20) ===\n${maps.output || 'N/A'}`;
        return { success: true, output: out };
      }

      case "log_tail": {
        const { filepath: ltPath, lines: ltLines = 50, search: ltSearch = "" } = args || {};
        if (!ltPath) return { success: false, error: "filepath is required" };
        // No subprocess at all: read the file directly. The search term
        // is a literal case-insensitive substring, never shell or regex
        // syntax, so it cannot break out into a command.
        const count = clampInt(ltLines, 50, 1, 1000);
        let text;
        try { text = await fs.readFile(path.resolve(String(ltPath)), 'utf8'); }
        catch { return { success: true, output: `Log file not found: ${ltPath}` }; }
        let outLines = text.split('\n');
        if (ltSearch) {
          const needle = String(ltSearch).toLowerCase();
          outLines = outLines.filter(l => l.toLowerCase().includes(needle));
        }
        return { success: true, output: outLines.slice(-count).join('\n') };
      }

      default:
        return { success: false, error: `Unknown tool: ${name}` };
    }
  } catch (error) {
    logger.error(`Tool execution error: ${name}`, error);
    return {
      success: false,
      error: error.message
    };
  }
};

// HTTP Routes
// Landing page: animated promo/showcase. The dashboard is one click away
// at /dashboard or /bridge. Visitors who already know the URL can pass
// ?app=1 to skip the landing page entirely.
//
// We hand-render promo/index.html so we can substitute __SITE_URL__ in the
// Open Graph / Twitter Card meta tags with the request's actual origin.
// Many social crawlers (Facebook, LinkedIn, Slack) require absolute URLs
// for og:image to render link previews correctly.
let _promoTemplate = null;
const getPromoTemplate = async () => {
  if (_promoTemplate) return _promoTemplate;
  _promoTemplate = await fs.readFile(path.join(__dirname, 'promo', 'index.html'), 'utf8');
  return _promoTemplate;
};
const renderPromo = async (req, res) => {
  try {
    const tpl = await getPromoTemplate();
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host  = (req.headers['x-forwarded-host']  || req.headers.host  || `localhost:${PORT}`).split(',')[0].trim();
    const siteUrl = `${proto}://${host}`;
    res.type('html').send(tpl.split('__SITE_URL__').join(siteUrl));
  } catch (err) {
    logger.error('renderPromo failed', err);
    res.status(500).send('Promo page unavailable');
  }
};

app.get('/', (req, res) => {
  if (req.query.app === '1') {
    return res.sendFile(path.join(__dirname, 'dashboard.html'));
  }
  return renderPromo(req, res);
});

// Match the trailing-slash form of the directory route too, so
// /promo/ also gets the templated render. The plain /promo/index.html
// (without trailing slash on the dir) is still served by express.static
// as a raw file — that's fine; meta tags simply won't be templated there.
app.get(['/promo', '/promo/'], renderPromo);

app.get(['/dashboard', '/bridge'], (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

// Direct test route for pages
app.get('/pages-test', (req, res) => {
  const pagesDir = path.join(__dirname, 'pages');
  res.json({
    pagesDir,
    exists: require('fs').existsSync(pagesDir),
    files: require('fs').existsSync(pagesDir) ? require('fs').readdirSync(pagesDir) : []
  });
});

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    server: 'enhanced-mcp-server',
    version: '1.0.0',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

app.get('/console', (req, res) => {
  res.sendFile(path.resolve('mcp-console.html'));
});

app.get('/api/status', (req, res) => {
  res.json({
    status: 'online',
    server: 'enhanced-mcp-server',
    version: '2.0.0',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

app.get('/api/metrics', (req, res) => {
  const cpus = os.cpus();
  const loadavg = os.loadavg();
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const memUsed = memTotal - memFree;
  const procMem = process.memoryUsage();
  res.json({
    cpu: {
      count: cpus.length,
      model: cpus[0]?.model?.trim() || 'Unknown',
      loadavg: { '1m': loadavg[0], '5m': loadavg[1], '15m': loadavg[2] },
      usagePercent: Math.min(100, parseFloat((loadavg[0] / cpus.length * 100).toFixed(1)))
    },
    memory: {
      total: memTotal,
      free: memFree,
      used: memUsed,
      totalFormatted: formatBytes(memTotal),
      usedFormatted: formatBytes(memUsed),
      freeFormatted: formatBytes(memFree),
      usagePercent: parseFloat((memUsed / memTotal * 100).toFixed(1))
    },
    process: {
      pid: process.pid,
      uptime: Math.round(process.uptime()),
      version: process.version,
      memory: {
        rss: formatBytes(procMem.rss),
        heapUsed: formatBytes(procMem.heapUsed),
        heapTotal: formatBytes(procMem.heapTotal)
      }
    },
    system: {
      uptime: Math.round(os.uptime()),
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch()
    },
    timestamp: Date.now()
  });
});

app.post('/api/tools/execute', async (req, res) => {
  const startedAt = Date.now();
  try {
    const { tool, args } = req.body;

    if (!tool) {
      return res.status(400).json({ success: false, error: 'Tool name is required' });
    }

    const result = await executeTool(tool, args);
    mcpRecord({
      source: 'rest',
      method: 'rest/execute',
      tool,
      durationMs: Date.now() - startedAt,
      success: result.success !== false,
      error: result.success === false ? (result.error || null) : null,
    });
    res.json(result);
  } catch (error) {
    logger.error('HTTP API error:', error);
    mcpRecord({
      source: 'rest',
      method: 'rest/execute',
      tool: req.body && req.body.tool,
      durationMs: Date.now() - startedAt,
      success: false,
      error: error.message,
    });
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────────────────
// MCP Activity API — read-only surface for the MCP Activity panel.
// ─────────────────────────────────────────────────────────────────────
app.get('/api/mcp/status', (req, res) => {
  res.json({
    status: mcpComputeStatus(),
    connected: mcpActivity.connected,
    clientInfo: mcpActivity.clientInfo,
    initializedAt: mcpActivity.initializedAt,
    lastSeenAt: mcpActivity.lastSeenAt,
    totals: mcpActivity.totals,
    serverTime: Date.now(),
  });
});
app.get('/api/mcp/activity', (req, res) => {
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100));
  // `since` is a monotonically-increasing event id (the `cursor` from a prior
  // response). Id-based — not timestamp-based — so events created in the same
  // millisecond can never be skipped. Oldest-unseen-first paging lets a
  // polling client drain bursts without losing events.
  const sinceId = parseInt(req.query.since, 10) || 0;
  const unseen = mcpActivity.events.filter((e) => e.id > sinceId);
  const page = unseen.slice(0, limit);
  const nextCursor = page.length
    ? page[page.length - 1].id
    : Math.max(sinceId, mcpActivity.nextId - 1);
  res.json({
    events: page.slice().reverse(),    // newest-first for UI insertion
    cursor: nextCursor,
    hasMore: unseen.length > page.length,
    oldestRetainedId: mcpActivity.events.length ? mcpActivity.events[0].id : 0,
    serverTime: Date.now(),
  });
});
app.get('/api/mcp/top-tools', (req, res) => {
  const windowParam = String(req.query.window || '1h');
  const windowMs = windowParam === '24h' ? 24 * 60 * 60 * 1000
                : windowParam === '5m' ? 5 * 60 * 1000
                : 60 * 60 * 1000;
  res.json({
    window: windowParam,
    tools: mcpTopTools(windowMs),
    serverTime: Date.now(),
  });
});

app.get('/api/tools', async (req, res) => {
  res.json({
    tools: [
      // Git
      { name: "git_status", description: "Get git repository status", category: "git" },
      { name: "git_log", description: "Get git commit history", category: "git" },
      { name: "git_diff", description: "Show git differences", category: "git" },
      { name: "git_branch", description: "List git branches", category: "git" },
      // File System
      { name: "list_files", description: "List files and directories", category: "filesystem" },
      { name: "read_file", description: "Read file contents", category: "filesystem" },
      { name: "write_file", description: "Write content to file", category: "filesystem" },
      { name: "create_directory", description: "Create a directory", category: "filesystem" },
      { name: "file_stats", description: "Get file metadata and stats", category: "filesystem" },
      { name: "delete_file", description: "Delete a file or directory", category: "filesystem" },
      { name: "move_file", description: "Move or rename a file", category: "filesystem" },
      { name: "copy_file", description: "Copy a file to new location", category: "filesystem" },
      { name: "find_files", description: "Find files by name pattern", category: "filesystem" },
      // System
      { name: "run_command", description: "Execute system command", category: "system" },
      { name: "system_info", description: "Get system information", category: "system" },
      { name: "cpu_load", description: "Get CPU load average", category: "system" },
      { name: "disk_usage", description: "Get disk space usage", category: "system" },
      { name: "memory_detail", description: "Detailed memory breakdown", category: "system" },
      { name: "node_info", description: "Node.js runtime information", category: "system" },
      { name: "npm_list", description: "List installed npm packages", category: "system" },
      { name: "npm_audit", description: "Run npm security audit", category: "system" },
      // Network
      { name: "fetch_url", description: "Make HTTP requests to any URL", category: "network" },
      // Data
      { name: "parse_json", description: "Parse and validate JSON string", category: "data" },
      { name: "format_json", description: "Format JSON with proper indentation", category: "data" },
      { name: "search_files", description: "Search for text within files", category: "data" },
      // Environment
      { name: "env_list", description: "List environment variables", category: "environment" },
      // Security
      { name: "security_audit", description: "Comprehensive automated security audit", category: "security" },
      { name: "http_headers_check", description: "Analyze HTTP security headers of any URL", category: "security" },
      { name: "ssl_check", description: "Check SSL certificate details and expiry", category: "security" },
      { name: "scan_sensitive_files", description: "Scan for sensitive files (.env, *.key, *.pem)", category: "security" },
      { name: "git_secrets_scan", description: "Scan git history for potential secrets/credentials", category: "security" },
      { name: "cve_check", description: "Check npm packages for CVEs and vulnerabilities", category: "security" },
      { name: "open_ports", description: "List open and listening ports from /proc/net/tcp", category: "security" },
      // Forensics
      { name: "file_checksum", description: "Compute MD5, SHA1, SHA256, SHA512 for a file", category: "forensics" },
      { name: "file_strings", description: "Extract printable strings from any file", category: "forensics" },
      { name: "file_hexdump", description: "Hex dump of file contents", category: "forensics" },
      { name: "file_type", description: "Detect file type using magic bytes", category: "forensics" },
      { name: "recent_files", description: "Find recently modified files (timeline analysis)", category: "forensics" },
      { name: "network_connections", description: "Show all TCP network connections by state", category: "forensics" },
      { name: "process_forensics", description: "Deep process inspection via /proc filesystem", category: "forensics" },
      { name: "log_tail", description: "Tail a log file with optional search filter", category: "forensics" }
    ]
  });
});

// Quick automated security scan endpoint
app.get('/api/security/scan', async (req, res) => {
  try {
    const result = await executeTool('security_audit', { directory: '.' });
    const ports = await executeTool('open_ports', {});
    const sensitive = await executeTool('scan_sensitive_files', { directory: '.' });
    res.json({
      timestamp: new Date().toISOString(),
      audit: result.output,
      ports: ports.output,
      sensitive: sensitive.output
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── AI-ASSISTED TRIAGE ─────────────────────────────────────────────────────
// Sends a Red Team / Security Audit finding to an LLM and returns a structured
// plain-English summary: per-item severity, what it means, why it matters,
// recommended next step.
//
// BYOK (bring your own key): the provider is selectable via TRIAGE_PROVIDER so
// triage keeps working even when one provider (e.g. Claude) is unavailable or
// rate-limited. Supported providers:
//   - anthropic  : Replit AI Integrations proxy, or a direct ANTHROPIC_API_KEY
//   - openai     : OPENAI_API_KEY (api.openai.com or any OPENAI_BASE_URL override)
//   - openrouter : OPENROUTER_API_KEY — gateway to hundreds of models, including
//                  free/open-weight ones (Llama, Mixtral, Qwen, DeepSeek, ...)
//   - ollama     : fully local/open-source, no API key required
//                  (https://ollama.com — run `ollama serve` + `ollama pull <model>`)
//   - custom     : any OpenAI-chat-completions-compatible endpoint
//                  (LM Studio, vLLM, llama.cpp server, Groq, Together, etc.)
// TRIAGE_PROVIDER defaults to 'anthropic' when unset, but auto-detects the
// first configured provider (in the order below) if TRIAGE_PROVIDER itself
// isn't set and Anthropic isn't configured — so setting just one provider's
// key is enough to get triage working.
const TRIAGE_KINDS = new Set([
  'inject', 'subdomain', 'portscan', 'auth', 'audit',
  'headers', 'ssl', 'cve', 'sensitive', 'gitsecrets',
]);
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];

const TRIAGE_PROVIDER_DEFAULTS = {
  anthropic: { model: 'claude-sonnet-4-6' },
  openai: { model: 'gpt-4o-mini', baseURL: 'https://api.openai.com/v1' },
  openrouter: { model: 'meta-llama/llama-3.3-70b-instruct:free', baseURL: 'https://openrouter.ai/api/v1' },
  ollama: { model: 'llama3.1', baseURL: 'http://localhost:11434/v1' },
  custom: { model: '', baseURL: '' },
};

let _anthropicClient = null;
function getAnthropicClient() {
  if (_anthropicClient) return _anthropicClient;
  // Prefer the Replit AI Integrations proxy (no user key required, billed to credits).
  if (process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY &&
      process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL) {
    _anthropicClient = new Anthropic({
      apiKey: process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY,
      baseURL: process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL,
    });
    return _anthropicClient;
  }
  // Fallback: standard Anthropic API key (direct billing on the user's Anthropic account).
  if (process.env.ANTHROPIC_API_KEY) {
    _anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    return _anthropicClient;
  }
  return null;
}

function isAnthropicConfigured() {
  return !!(
    (process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY && process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL) ||
    process.env.ANTHROPIC_API_KEY
  );
}

// Returns { provider, model, apiKey, baseURL } for a resolved OpenAI-compatible
// provider, or null if that provider has no usable config. Ollama needs no key.
function resolveOpenAiCompatConfig(provider) {
  const d = TRIAGE_PROVIDER_DEFAULTS[provider];
  if (!d) return null;
  const model = process.env.TRIAGE_MODEL || d.model;
  if (provider === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    return { provider, model, apiKey, baseURL: process.env.OPENAI_BASE_URL || d.baseURL };
  }
  if (provider === 'openrouter') {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) return null;
    return { provider, model, apiKey, baseURL: process.env.OPENROUTER_BASE_URL || d.baseURL };
  }
  if (provider === 'ollama') {
    // Local + open-source: no API key needed, but require an explicit opt-in
    // (OLLAMA_BASE_URL or OLLAMA_ENABLED=true) so triage doesn't silently report
    // "configured" against a default localhost URL nobody set up.
    const ollamaEnabled = (process.env.OLLAMA_ENABLED || '').trim().toLowerCase() === 'true';
    if (!process.env.OLLAMA_BASE_URL && !ollamaEnabled) return null;
    return { provider, model, apiKey: process.env.OLLAMA_API_KEY || 'ollama', baseURL: process.env.OLLAMA_BASE_URL || d.baseURL };
  }
  if (provider === 'custom') {
    const baseURL = process.env.CUSTOM_AI_BASE_URL;
    if (!baseURL) return null;
    return { provider, model: process.env.CUSTOM_AI_MODEL || model, apiKey: process.env.CUSTOM_AI_API_KEY || 'none', baseURL };
  }
  return null;
}

const TRIAGE_PROVIDER_ORDER = ['anthropic', 'openai', 'openrouter', 'ollama', 'custom'];

// Resolves which provider is actually usable right now. Honors an explicit
// TRIAGE_PROVIDER pin; otherwise auto-detects the first configured provider,
// which is what lets a dropped/rate-limited Claude key fail over to whatever
// BYOK provider *is* set without any code change.
function resolveTriageProvider() {
  const pinned = (process.env.TRIAGE_PROVIDER || '').toLowerCase().trim();
  // An unsupported pin (typo'd provider name) must fail closed, not silently
  // auto-detect — otherwise a misconfigured TRIAGE_PROVIDER could route
  // security-triage payloads to a provider the operator never intended.
  if (pinned && !TRIAGE_PROVIDER_ORDER.includes(pinned)) return null;
  const order = pinned ? [pinned] : TRIAGE_PROVIDER_ORDER;
  for (const provider of order) {
    if (provider === 'anthropic') {
      if (isAnthropicConfigured()) return { provider: 'anthropic', model: process.env.TRIAGE_MODEL || TRIAGE_PROVIDER_DEFAULTS.anthropic.model };
    } else {
      const cfg = resolveOpenAiCompatConfig(provider);
      if (cfg) return cfg;
    }
  }
  return null;
}

async function callOpenAiCompat(cfg, system, prompt) {
  const url = `${cfg.baseURL.replace(/\/+$/, '')}/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${cfg.apiKey}`,
      ...(cfg.provider === 'openrouter' ? {
        'HTTP-Referer': 'https://github.com/Jacobcdsmith/MCP-Commander-Console',
        'X-Title': 'MCP Commander Console',
      } : {}),
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 8192,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    const err = new Error(`${cfg.provider} request failed (${resp.status}): ${body.slice(0, 500)}`);
    err.status = resp.status >= 400 && resp.status < 600 ? resp.status : 502;
    throw err;
  }
  const data = await resp.json();
  return data?.choices?.[0]?.message?.content || '';
}

async function runTriageCompletion(prompt) {
  const resolved = resolveTriageProvider();
  if (!resolved) return null;
  const system = 'You output STRICT JSON only. No prose, no markdown fences.';
  if (resolved.provider === 'anthropic') {
    const client = getAnthropicClient();
    if (!client) return null;
    const message = await client.messages.create({
      model: resolved.model,
      max_tokens: 8192,
      system,
      messages: [{ role: 'user', content: prompt }],
    });
    const block = message.content && message.content[0];
    const text = block && block.type === 'text' ? block.text : '';
    return { text, provider: resolved.provider, model: resolved.model };
  }
  const text = await callOpenAiCompat(resolved, system, prompt);
  return { text, provider: resolved.provider, model: resolved.model };
}

const TRIAGE_KIND_DESCRIPTIONS = {
  inject: 'Web injection probe results (SQL injection / XSS / command injection). Each item has a label, payload, HTTP status, body snippet, and a heuristic `vulnerable` flag. A "vulnerable" signal is heuristic — error string match or HTTP 500 — not confirmed exploitability.',
  subdomain: 'DNS subdomain enumeration. Resolved subdomains may indicate live hosts or attack surface that the operator may not realize is exposed.',
  portscan: 'TCP port scan against a single host. Open ports — especially database, admin, or remote-access ports — should be flagged.',
  auth: 'Credential-stuffing simulation against a login endpoint. A "hit" is any non-401/403/429 response — heuristic, not confirmed compromise. Any hit at all is worth highlighting.',
  audit: 'Local security audit of this server: open ports, sensitive files (.env / *.key / *.pem), and config issues. Output is text from shell scans.',
  headers: 'HTTP security-header analysis of a single URL. The output lists which protective response headers (Strict-Transport-Security, Content-Security-Policy, X-Content-Type-Options, X-Frame-Options, Referrer-Policy) are present or missing, plus informational fingerprinting headers (Server, X-Powered-By, Cache-Control), and a "Security Score" of N/5 protective headers present. Missing protective headers are real hardening gaps; a leaked Server / X-Powered-By is a low-severity info leak. Treat this as a configuration finding for the URL — not an exploitable vulnerability on its own.',
  ssl: 'TLS/SSL certificate inspection for a hostname (subject, issuer, notBefore/notAfter, SHA-256 fingerprint, days-until-expiry). Flag: expired or near-expiry certs (<30 days), self-signed or unknown-issuer certs, hostname mismatch, weak algorithms, or "no SSL" plaintext-only services. Cert hygiene is operational — call out the concrete remediation (renew, switch CA, enforce HTTPS).',
  cve: 'Output of `npm audit` for the server\'s own dependency tree. Includes per-severity counts (critical / high / moderate / low) and a list of affected packages with the underlying CVE titles or CWE references. Critical / high entries with available fixes are the priority. If the report is empty / clean, say so honestly — do not invent risk.',
  sensitive: 'Filesystem scan for secret-bearing files (.env*, *.pem, *.key, id_rsa, *.token, .netrc, .htpasswd, shadow/passwd) plus a high-entropy token-pattern grep across JSON / env / config files. Any committed secret material is high severity; mere presence of a local .env (uncommitted) is lower severity. Distinguish between "file exists on disk" and "file is exposed/committed".',
  gitsecrets: 'Scan of git history (last 20 commits + full log -p grep) for embedded credential patterns (password=, secret=, token=, api_key=, private_key=). Any real-looking credential in history is high/critical — git history is effectively public once pushed and rewriting history is the only fix. Note clearly when matches look like placeholders, examples, or test fixtures vs. live credentials.',
};

function buildTriagePrompt(kind, payload) {
  const desc = TRIAGE_KIND_DESCRIPTIONS[kind] || 'Security finding.';
  // Bound the payload so we never send a runaway blob to the model.
  const payloadText = JSON.stringify(payload, null, 2);
  const trimmed = payloadText.length > 18000
    ? payloadText.slice(0, 18000) + '\n…[truncated for length]'
    : payloadText;
  return `You are a senior security analyst triaging output from an automated red-team / security-audit tool.

Tool kind: ${kind}
Tool description: ${desc}

Raw tool output (JSON or text):
\`\`\`
${trimmed}
\`\`\`

Produce a triage summary as STRICT JSON ONLY (no prose before or after, no markdown code fence). Schema:

{
  "overall_severity": "critical" | "high" | "medium" | "low" | "informational",
  "summary": "<one short sentence summarizing the whole finding>",
  "items": [
    {
      "severity": "critical" | "high" | "medium" | "low" | "informational",
      "title": "<short title, <= 80 chars>",
      "what": "<1-2 sentences in plain English: what was actually observed>",
      "why":  "<1-2 sentences: why an operator should care>",
      "next_step": "<1 concrete recommended action>"
    }
  ]
}

Rules:
- Return at most 8 items. Prioritize the most severe / most actionable. If there is nothing notable, return a single informational item that says so.
- Items MUST be sorted most-severe first.
- Use "informational" for clean / no-finding results — never invent risk that the data does not support.
- Be honest about heuristics: if a signal is weak, say so in "what".
- No backticks, no Markdown, no commentary outside the JSON object.`;
}

function clampSeverity(s) {
  const v = String(s || '').toLowerCase().trim();
  return SEVERITIES.includes(v) ? v : 'informational';
}

function normalizeTriage(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('model returned non-object');
  const items = Array.isArray(raw.items) ? raw.items.slice(0, 8) : [];
  const cleanItems = items.map((it) => ({
    severity: clampSeverity(it && it.severity),
    title: String(it?.title || 'Untitled').slice(0, 200),
    what: String(it?.what || '').slice(0, 1200),
    why: String(it?.why || '').slice(0, 1200),
    next_step: String(it?.next_step || '').slice(0, 800),
  }));
  // Re-sort defensively (model is asked to do this but we trust nothing).
  const order = Object.fromEntries(SEVERITIES.map((s, i) => [s, i]));
  cleanItems.sort((a, b) => order[a.severity] - order[b.severity]);
  return {
    overall_severity: clampSeverity(raw.overall_severity),
    summary: String(raw.summary || '').slice(0, 500),
    items: cleanItems,
  };
}

function extractJson(text) {
  const t = String(text || '').trim();
  // Strip ```json fences if the model sneaks them in.
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return JSON.parse(fenced[1]);
  // Otherwise find the first { ... last } pair.
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first >= 0 && last > first) return JSON.parse(t.slice(first, last + 1));
  return JSON.parse(t);
}

app.get('/api/triage/status', (req, res) => {
  const resolved = resolveTriageProvider();
  res.json({
    configured: !!resolved,
    provider: resolved?.provider || null,
    model: resolved?.model || null,
    // What's available to switch to via env vars, regardless of what's active now.
    providers: TRIAGE_PROVIDER_ORDER.map((provider) => ({
      provider,
      configured: provider === 'anthropic' ? isAnthropicConfigured() : !!resolveOpenAiCompatConfig(provider),
    })),
  });
});

app.post('/api/triage', async (req, res) => {
  const { kind, payload } = req.body || {};
  if (!kind || !TRIAGE_KINDS.has(kind)) {
    return res.status(400).json({
      success: false,
      error: `kind is required and must be one of: ${[...TRIAGE_KINDS].join(', ')}`,
    });
  }
  if (payload === undefined || payload === null) {
    return res.status(400).json({ success: false, error: 'payload is required' });
  }
  const startedAt = Date.now();
  try {
    const prompt = buildTriagePrompt(kind, payload);
    const result = await runTriageCompletion(prompt);
    if (!result) {
      return res.status(503).json({
        success: false,
        error: 'AI triage is not configured on this server. Set an API key for one supported provider (ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, OLLAMA_BASE_URL or OLLAMA_ENABLED=true, or CUSTOM_AI_BASE_URL) — see .env.example.',
      });
    }
    let parsed;
    try {
      parsed = extractJson(result.text);
    } catch (e) {
      logger.error('triage JSON parse failed', e);
      return res.status(502).json({
        success: false,
        error: 'Model returned malformed JSON.',
        raw: result.text.slice(0, 4000),
      });
    }
    const triage = normalizeTriage(parsed);
    res.json({
      success: true,
      kind,
      provider: result.provider,
      model: result.model,
      durationMs: Date.now() - startedAt,
      triage,
    });
  } catch (e) {
    logger.error('triage call failed', e);
    const status = e?.status && Number.isInteger(e.status) ? e.status : 500;
    res.status(status).json({
      success: false,
      error: e?.message || 'Triage request failed',
    });
  }
});

// ─── RED TEAM TESTING ROUTES ────────────────────────────────────────────────

// Injection probe tool
app.post('/api/redteam/inject', async (req, res) => {
  const { url: targetUrl, category = 'sqli' } = req.body || {};
  if (!targetUrl) return res.status(400).json({ success: false, error: 'url is required' });

  const payloads = {
    sqli: [
      { label: "Single Quote",       payload: "'" },
      { label: "OR 1=1",             payload: "' OR 1=1--" },
      { label: "UNION SELECT",       payload: "' UNION SELECT null,null--" },
      { label: "Stacked Query",      payload: "'; DROP TABLE users--" },
      { label: "Blind Boolean",      payload: "' AND 1=1--" },
    ],
    xss: [
      { label: "Script Tag",         payload: '<script>alert(1)</script>' },
      { label: "IMG onerror",        payload: '<img src=x onerror=alert(1)>' },
      { label: "SVG onload",         payload: '<svg onload=alert(1)>' },
      { label: "Javascript URI",     payload: 'javascript:alert(1)' },
      { label: "Attribute Inject",   payload: '" onmouseover="alert(1)"' },
    ],
    cmdi: [
      { label: "Semicolon",          payload: '; id' },
      { label: "Pipe",               payload: '| id' },
      { label: "Backtick",           payload: '`id`' },
      { label: "Dollar Subshell",    payload: '$(id)' },
      { label: "Newline Inject",     payload: '%0a id' },
    ],
  };

  const targetPayloads = payloads[category] || payloads['sqli'];
  const results = [];

  const sqliPatterns = /sql|syntax|mysql|ora-|pg_|sqlite|odbc|jdbc|query|where clause|unclosed quotation/i;
  const xssPatterns = /<script|alert\(|onerror=|onload=/i;
  const cmdiPatterns = /uid=|gid=|groups=|root:|sh:|bash:|permission denied|command not found/i;

  const patternMap = { sqli: sqliPatterns, xss: xssPatterns, cmdi: cmdiPatterns };
  const matchPattern = patternMap[category] || sqliPatterns;

  for (const { label, payload } of targetPayloads) {
    let probeUrl;
    try {
      const u = new URL(targetUrl);
      u.searchParams.set('q', payload);
      probeUrl = u.toString();
    } catch (_) {
      probeUrl = targetUrl + (targetUrl.includes('?') ? '&' : '?') + 'q=' + encodeURIComponent(payload);
    }

    let status = null, bodySnippet = '', vulnerable = false, error = null;
    try {
      const resp = await fetch(probeUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
        headers: { 'User-Agent': 'RedTeamProbe/1.0 (Internal Safety Testing)' }
      });
      status = resp.status;
      const text = await resp.text();
      bodySnippet = text.substring(0, 300);
      vulnerable = matchPattern.test(text) || status === 500;
    } catch (e) {
      error = e.message;
    }

    results.push({ label, payload, status, bodySnippet, vulnerable, error });
  }

  res.json({ success: true, category, target: targetUrl, results });
});

// Subdomain enumeration tool
app.post('/api/redteam/subdomain', async (req, res) => {
  const { domain } = req.body || {};
  if (!domain) return res.status(400).json({ success: false, error: 'domain is required' });

  const cleanDomain = domain.replace(/^https?:\/\//, '').split('/')[0].trim();
  const wordlist = [
    'www', 'api', 'mail', 'dev', 'staging', 'admin', 'portal', 'dashboard',
    'app', 'cdn', 'static', 'assets', 'blog', 'shop', 'store', 'support',
    'docs', 'help', 'vpn', 'remote', 'git', 'gitlab', 'jenkins', 'ci',
    'test', 'qa', 'beta', 'preview', 'ftp', 'smtp', 'pop', 'imap',
    'ns1', 'ns2', 'mx', 'mx1', 'mx2', 'exchange', 'autodiscover',
    'internal', 'intranet', 'extranet', 'login', 'auth', 'sso', 'id'
  ];

  const { promises: dnsPromises } = await import('dns');
  const results = [];

  for (const sub of wordlist) {
    const candidate = `${sub}.${cleanDomain}`;
    let resolved = false, addresses = [], error = null;
    try {
      const addrs = await dnsPromises.resolve4(candidate);
      resolved = true;
      addresses = addrs;
    } catch (e) {
      error = e.code || e.message;
    }
    results.push({ subdomain: candidate, resolved, addresses, error });
  }

  const found = results.filter(r => r.resolved);
  res.json({ success: true, domain: cleanDomain, total: wordlist.length, found: found.length, results });
});

// Port scan against a target host
app.post('/api/redteam/portscan', async (req, res) => {
  const { host, ports: portSpec = 'common' } = req.body || {};
  if (!host) return res.status(400).json({ success: false, error: 'host is required' });

  const cleanHost = host.trim();
  const commonPorts = [21,22,23,25,53,80,110,143,443,445,3306,3389,5432,5900,6379,8080,8443,8888,9200,27017];
  const webPorts = [80,443,8080,8443,8888,3000,3001,5000,5001,8000,8001,9000,9443];

  let portList;
  if (portSpec === 'web') {
    portList = webPorts;
  } else if (portSpec === 'common') {
    portList = commonPorts;
  } else {
    const nums = String(portSpec).split(',').map(p => parseInt(p.trim(), 10)).filter(n => n > 0 && n <= 65535);
    portList = [...new Set(nums)].slice(0, 50);
    if (portList.length === 0) portList = commonPorts;
  }

  const net = await import('net');
  const results = [];

  const probe = (port) => new Promise((resolve) => {
    const socket = new net.Socket();
    const timeout = 1500;
    let open = false;
    socket.setTimeout(timeout);
    socket.on('connect', () => { open = true; socket.destroy(); });
    socket.on('timeout', () => { socket.destroy(); });
    socket.on('error', () => { socket.destroy(); });
    socket.on('close', () => { resolve({ port, open }); });
    socket.connect(port, cleanHost);
  });

  const BATCH = 10;
  for (let i = 0; i < portList.length; i += BATCH) {
    const batch = portList.slice(i, i + BATCH);
    const batchResults = await Promise.all(batch.map(probe));
    results.push(...batchResults);
  }

  const openPorts = results.filter(r => r.open);
  res.json({ success: true, host: cleanHost, scanned: results.length, open: openPorts.length, results });
});

// Auth brute-force simulation tool
app.post('/api/redteam/auth', async (req, res) => {
  const { loginUrl, username, passwordList } = req.body || {};
  if (!loginUrl || !username || !passwordList) {
    return res.status(400).json({ success: false, error: 'loginUrl, username, and passwordList are required' });
  }

  const passwords = passwordList.split(/\r?\n/).map(p => p.trim()).filter(Boolean).slice(0, 50);
  if (passwords.length === 0) {
    return res.status(400).json({ success: false, error: 'passwordList must contain at least one password' });
  }

  const results = [];
  for (const password of passwords) {
    let status = null, snippet = '', hit = false, error = null;
    try {
      const resp = await fetch(loginUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'RedTeamProbe/1.0 (Internal Safety Testing)'
        },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(8000)
      });
      status = resp.status;
      const text = await resp.text();
      snippet = text.substring(0, 200);
      hit = ![401, 403, 429].includes(status);
    } catch (e) {
      error = e.message;
    }
    results.push({ password, status, snippet, hit, error });
  }

  const hits = results.filter(r => r.hit);
  res.json({ success: true, loginUrl, username, attempted: results.length, hits: hits.length, results });
});

// Suppress browser favicon 404
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Start HTTP server

app.listen(PORT, '0.0.0.0', () => {
  logger.info(`Dashboard server running on http://0.0.0.0:${PORT}`);
});

// MCP Tools Handler
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const startedAt = Date.now();

  try {
    const result = await executeTool(name, args);

    if (result.success) {
      mcpRecord({
        source: 'mcp', method: 'tools/call', tool: name,
        durationMs: Date.now() - startedAt, success: true,
      });
      return {
        content: [{
          type: "text",
          text: result.output
        }]
      };
    } else {
      mcpRecord({
        source: 'mcp', method: 'tools/call', tool: name,
        durationMs: Date.now() - startedAt, success: false,
        error: result.error || 'Unknown error',
      });
      return {
        content: [{
          type: "text",
          text: result.error || 'Unknown error'
        }],
        isError: true
      };
    }
  } catch (error) {
    logger.error(`MCP tool execution error: ${name}`, error);
    mcpRecord({
      source: 'mcp', method: 'tools/call', tool: name,
      durationMs: Date.now() - startedAt, success: false,
      error: error.message,
    });
    return {
      content: [{
        type: "text",
        text: `Error: ${error.message}`
      }],
      isError: true
    };
  }
});

// Tool definitions
server.setRequestHandler(ListToolsRequestSchema, async () => {
  mcpRecord({ source: 'mcp', method: 'tools/list', success: true, durationMs: 0 });
  return {
    tools: [
      // Git Tools
      {
        name: "git_status",
        description: "Get git repository status",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        }
      },
      {
        name: "git_log",
        description: "Get git commit history",
        inputSchema: {
          type: "object",
          properties: {
            count: { type: "number", description: "Number of commits to show", default: 10 }
          },
          required: []
        }
      },
      {
        name: "git_diff",
        description: "Show git differences",
        inputSchema: {
          type: "object",
          properties: {
            file: { type: "string", description: "Specific file to diff" },
            staged: { type: "boolean", description: "Show staged changes", default: false }
          },
          required: []
        }
      },
      {
        name: "git_branch",
        description: "List git branches",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        }
      },

      // File System Tools
      {
        name: "list_files",
        description: "List files and directories",
        inputSchema: {
          type: "object",
          properties: {
            directory: { type: "string", description: "Directory to list", default: "." },
            pattern: { type: "string", description: "File pattern to match", default: "*" },
            hidden: { type: "boolean", description: "Include hidden files", default: false }
          },
          required: []
        }
      },
      {
        name: "read_file",
        description: "Read file contents",
        inputSchema: {
          type: "object",
          properties: {
            filepath: { type: "string", description: "Path to file to read" }
          },
          required: ["filepath"]
        }
      },
      {
        name: "write_file",
        description: "Write content to file",
        inputSchema: {
          type: "object",
          properties: {
            filepath: { type: "string", description: "Path to file to write" },
            content: { type: "string", description: "Content to write" }
          },
          required: ["filepath", "content"]
        }
      },
      {
        name: "create_directory",
        description: "Create a directory",
        inputSchema: {
          type: "object",
          properties: {
            dirpath: { type: "string", description: "Path of directory to create" },
            recursive: { type: "boolean", description: "Create parent directories", default: true }
          },
          required: ["dirpath"]
        }
      },

      // System Tools
      {
        name: "run_command",
        description: "Execute system command",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Command to execute" },
            async: { type: "boolean", description: "Run asynchronously", default: false }
          },
          required: ["command"]
        }
      },
      {
        name: "system_info",
        description: "Get system information",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        }
      },

      // Data Processing Tools  
      {
        name: "parse_json",
        description: "Parse and validate JSON string",
        inputSchema: {
          type: "object",
          properties: {
            jsonString: { type: "string", description: "JSON string to parse" }
          },
          required: ["jsonString"]
        }
      },
      {
        name: "format_json",
        description: "Format JSON with proper indentation",
        inputSchema: {
          type: "object",
          properties: {
            jsonString: { type: "string", description: "JSON string to format" },
            indent: { type: "number", description: "Number of spaces for indentation", default: 2 }
          },
          required: ["jsonString"]
        }
      },
      {
        name: "search_files",
        description: "Search for text within files",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Text to search for" },
            searchDir: { type: "string", description: "Directory to search in", default: "." },
            fileExtensions: {
              type: "array",
              items: { type: "string" },
              description: "File extensions to include in search"
            }
          },
          required: ["query"]
        }
      }
    ]
  };
});

// Ping handler is now built into the server by default

process.on('SIGINT', async () => {
  logger.info('Shutting down server...');
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  process.exit(1);
});

logger.info('Enhanced MCP Server starting...');

// Hook the MCP server lifecycle so the Activity panel can show
// "CONNECTED / IDLE / NEVER", client identity, and a real handshake event.
server.oninitialized = () => {
  const ver = typeof server.getClientVersion === 'function' ? server.getClientVersion() : null;
  mcpActivity.clientInfo = ver ? { name: ver.name, version: ver.version } : null;
  mcpActivity.initializedAt = Date.now();
  mcpActivity.lastSeenAt = Date.now();
  mcpActivity.connected = true;
  mcpRecord({
    source: 'mcp',
    method: 'initialize',
    tool: null,
    success: true,
    durationMs: 0,
  });
  logger.info(`MCP client connected: ${ver ? ver.name + ' ' + ver.version : 'unknown'}`);
};

const _mcpTransport = new StdioServerTransport();
const _markDisconnected = () => {
  if (mcpActivity.connected) {
    mcpActivity.connected = false;
    logger.info('MCP client disconnected');
  }
};
const _origOnClose = _mcpTransport.onclose;
_mcpTransport.onclose = () => {
  _markDisconnected();
  if (typeof _origOnClose === 'function') _origOnClose();
};
// StdioServerTransport's `onclose` only fires on explicit close(); stdin EOF
// (the actual disconnect signal for an MCP stdio client) doesn't reach it.
// Listen for stdin end/close so the Activity panel can flip CONNECTED→IDLE.
process.stdin.on('end',   _markDisconnected);
process.stdin.on('close', _markDisconnected);
server.connect(_mcpTransport);
// Also hook the SDK-level onclose AFTER connect — the SDK installs its own
// transport.onclose during connect(), so the server-level callback is the
// most reliable place to learn about a closed protocol session.
const _origServerOnClose = server.onclose;
server.onclose = () => {
  _markDisconnected();
  if (typeof _origServerOnClose === 'function') _origServerOnClose();
};
logger.info('Enhanced MCP Server ready!');

