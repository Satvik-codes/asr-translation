import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      // Keep the app on one origin so video Range requests and SSE just work.
      '/api': { target: 'http://127.0.0.1:8000', changeOrigin: true },
    },
  },
})
