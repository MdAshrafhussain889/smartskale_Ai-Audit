import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  if (mode === 'production' && !env.VITE_API_BASE_URL) {
    throw new Error(
      'VITE_API_BASE_URL is not set. A production build that falls back to ' +
        'http://localhost:8000 would silently break the deployed app. ' +
        'Set VITE_API_BASE_URL (e.g. Vercel env var) and rebuild.'
    )
  }

  return {
    plugins: [react(), tailwindcss()],
  }
})