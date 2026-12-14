import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import electron from 'vite-plugin-electron/simple';

// Ensure Electron isn't forced into Node-only mode when launched from an Electron-based IDE terminal.
delete process.env.ELECTRON_RUN_AS_NODE;

// Runtime Node dependencies of the main process stay as normal require()s instead of being bundled.
const mainExternals = ['express', 'ws', 'qrcode', '@deepgram/sdk', 'dotenv', 'bufferutil', 'utf-8-validate'];

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    electron({
      main: {
        entry: 'electron/main.ts',
        vite: { build: { rolldownOptions: { external: mainExternals } } },
      },
      preload: {
        input: 'electron/preload.ts',
      },
    }),
  ],
  // Relative asset paths so the built HUD also loads from file:// (npm run preview).
  base: './',
  build: { outDir: 'dist' },
});
