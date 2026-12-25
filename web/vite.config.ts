import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// FLIMMER_API overrides the backend the dev server proxies to (default: the app's own port).
const apiTarget = process.env.FLIMMER_API ?? 'http://127.0.0.1:43300'

/** The two Latin fonts are asked for with the page, not only once the stylesheet has been read. */
const FONTS = /(bricolage-grotesque-latin-wdth|instrument-sans-latin-wght)-normal-[^/]*\.woff2$/
const preloadFonts: Plugin = {
  name: 'preload-fonts',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler: (_html, { bundle }) =>
      Object.keys(bundle ?? {})
        .filter((f) => FONTS.test(f))
        .map((f) => ({
          tag: 'link',
          attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: `/${f}`, crossorigin: true },
          injectTo: 'head-prepend' as const,
        })),
  },
}

export default defineConfig({
  plugins: [react(), preloadFonts],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': apiTarget,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'baseline-widely-available',
    sourcemap: false,
    // hls.js (580 kB) is one library and only loaded by the player; everything else stays far below.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'vendor-router', test: /node_modules[\\/]react-router/ },
            { name: 'vendor-query', test: /node_modules[\\/]@tanstack/ },
            { name: 'vendor-hls', test: /node_modules[\\/]hls\.js/ },
          ],
        },
      },
    },
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-router', '@tanstack/react-query'],
  },
})
