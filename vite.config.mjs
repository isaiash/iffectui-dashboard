import { defineConfig } from 'vite';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// iffectUI is consumed from the git submodule at ./iffectui.
const iffectui = fileURLToPath(new URL('./iffectui/src', import.meta.url));

export default defineConfig({
  plugins: [tailwind()],
  resolve: {
    alias: { '@iffectui': iffectui },
    // Files inside the submodule resolve their packages from this repo's node_modules.
    dedupe: ['react', 'react-dom', 'radix-ui', 'lucide-react'],
  },
  // The CQRS API runs on its own port (npm run dashboard starts both).
  server: { proxy: { '/api': { target: `http://127.0.0.1:${process.env.API_PORT ?? 4174}`, changeOrigin: false } } },
  oxc: { jsx: { runtime: 'automatic' } },
});
