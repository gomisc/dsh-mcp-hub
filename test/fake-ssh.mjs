#!/usr/bin/env node
// Test double for OpenSSH used by test/plugin.test.mjs.
//
// Parses `-L 127.0.0.1:<localPort>:<remoteHost>:<remotePort>` from the ssh
// command line, listens on the local side and TCP-proxies every connection to
// the remote side. The ssh host, `-o` options and everything else are ignored.
// Writes its PID into $FAKE_SSH_PID_FILE when that variable is set.
// `--delay-ms=<n>` delays listen() by n milliseconds (used to test dispose
// during tunnel startup).
// `--exit-after-ms=<n>` exits with code 1 after n milliseconds (simulates a
// tunnel process that dies after becoming ready).
// On SIGTERM the default Node behaviour terminates the process.
import net from 'node:net';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const pidFile = process.env.FAKE_SSH_PID_FILE;
if (pidFile) {
  try {
    fs.writeFileSync(pidFile, String(process.pid));
  } catch {
    // best effort
  }
}
let delayMs = 0;
let exitAfterMs = 0;
for (const arg of argv) {
  const delayMatch = /^--delay-ms=(\d+)$/.exec(arg);
  if (delayMatch) delayMs = Number(delayMatch[1]);
  const exitMatch = /^--exit-after-ms=(\d+)$/.exec(arg);
  if (exitMatch) exitAfterMs = Number(exitMatch[1]);
}
if (exitAfterMs > 0) {
  setTimeout(() => process.exit(1), exitAfterMs);
}
let forward = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '-L' && i + 1 < argv.length) {
    forward = argv[i + 1];
    break;
  }
}
if (!forward) {
  process.stderr.write('fake-ssh: missing -L forward argument\n');
  process.exit(2);
}
const match = /^([^:]+):(\d+):([^:]+):(\d+)$/.exec(forward);
if (!match) {
  process.stderr.write(`fake-ssh: unsupported -L spec: ${forward}\n`);
  process.exit(2);
}
const [, bindHost, bindPortText, remoteHost, remotePortText] = match;
const bindPort = Number(bindPortText);
const remotePort = Number(remotePortText);

const server = net.createServer((socket) => {
  socket.on('error', () => {});
  const upstream = net.connect({ host: remoteHost, port: remotePort });
  upstream.on('error', () => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  socket.on('error', () => {
    try {
      upstream.destroy();
    } catch {
      // ignore
    }
  });
  socket.pipe(upstream);
  upstream.pipe(socket);
  socket.on('close', () => {
    try {
      upstream.destroy();
    } catch {
      // ignore
    }
  });
  upstream.on('close', () => {
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
});

server.on('error', (error) => {
  process.stderr.write(`fake-ssh: listen error: ${error.message}\n`);
  process.exit(1);
});

const startListening = () => {
  server.listen(bindPort, bindHost);
};
if (delayMs > 0) {
  setTimeout(startListening, delayMs);
} else {
  startListening();
}
