import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * What the built page may load: its own files, and the one model a person can choose to download
 * from Hugging Face. Pictures never leave the machine: nothing else is reachable. WebAssembly
 * needs 'wasm-unsafe-eval'. The dev server injects inline scripts and styles, so it goes without.
 */
const CONTENT_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self' https://huggingface.co https://*.huggingface.co https://*.hf.co",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

/** Puts the content policy and the version into the page. */
function headAndAbout(): Plugin {
  return {
    name: 'wayb-html',
    transformIndexHtml: {
      order: 'pre',
      handler: (html, { server }) =>
        html
          .replace(
            '<!--csp-->',
            server
              ? ''
              : `<meta http-equiv="Content-Security-Policy" content="${CONTENT_POLICY}" />`,
          )
          .replace('<!--version-->', version),
    },
  };
}

/** THIRD_PARTY_NOTICES.md next to the page, as text, for the link under 帮助 and 关于. */
function notices(): Plugin {
  const name = 'third-party-notices.txt';
  const source = () => readFileSync(new URL('./THIRD_PARTY_NOTICES.md', import.meta.url));
  return {
    name: 'wayb-notices',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: name, source: source() });
    },
    configureServer(server) {
      server.middlewares.use(`/${name}`, (_request, response) => {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.end(source());
      });
    },
  };
}

/**
 * Cross-origin isolation would let the subject model use several threads, but static hosts
 * cannot send these headers, and WebKit then refuses a module worker the page reloads from its
 * cache. So the page is served without them, on one thread; WAYB_ISOLATION=on turns them on to
 * compare.
 */
const ISOLATION =
  process.env.WAYB_ISOLATION !== 'on'
    ? {}
    : {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      };

export default defineConfig({
  // Relative, so the built page works from any folder or path.
  base: './',
  plugins: [headAndAbout(), notices()],
  worker: { format: 'es' },
  build: {
    target: ['es2022', 'safari16.4', 'chrome113', 'firefox115', 'edge113'],
    cssTarget: ['safari16.4', 'chrome113', 'firefox115', 'edge113'],
    // The polyfill would fetch() modules from places the content policy may not allow.
    modulePreload: { polyfill: false },
    // onnxruntime-web is loaded only when "选择主体" is used.
    chunkSizeWarningLimit: 1024,
  },
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  server: { headers: ISOLATION },
  preview: { headers: ISOLATION },
});
