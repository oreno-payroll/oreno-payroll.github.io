import { defineConfig, devices } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4177';

export default defineConfig({
  testDir: '.',
  testMatch: '**/e2e-payroll-spec.mjs',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  // Fail on the first regression; do not hide an auth-gate failure behind a retry.
  retries: 0,
  // Isolate Chromium cold starts across desktop and mobile to reduce CPU contention.
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../node_modules/.cache/payroll-playwright',
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    serviceWorkers: 'block',
  },
  projects: [
    { name: 'desktop-chromium', use: { ...devices['Desktop Chrome'], browserName: 'chromium', headless: true } },
    // Only device-independent fixture permutations are desktop-only.
    // All untagged UI, auth, PDF and PWA tests still run on both devices.
    { name: 'mobile-chromium', grepInvert: /(?:^|\s)@desktop-logic(?:\s|$)/, use: { ...devices['Pixel 7'], browserName: 'chromium', headless: true } },
  ],
  webServer: {
    // Python's default request logger writes every asset GET to stderr.
    // Keep HTTP errors and exceptions visible, suppress successful requests.
    command: `python3 -u -c 'import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
class Handler(SimpleHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if str(code).startswith(("4", "5")):
            super().log_request(code, size)
os.chdir("dist")
# Queue concurrent browser asset requests instead of using the Python
# small default listen backlog during cold starts and shell installation.
class Server(ThreadingHTTPServer):
    request_queue_size = 64
Server(("127.0.0.1", 4177), Handler).serve_forever()'`,
    url: baseURL + '/index.html',
    cwd: '..',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
