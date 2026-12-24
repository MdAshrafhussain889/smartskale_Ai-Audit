const apiBase = import.meta.env.VITE_API_BASE_URL

if (!apiBase && import.meta.env.PROD) {
  throw new Error(
    'VITE_API_BASE_URL is not set. Configure it during the production build; ' +
      'falling back to localhost would silently break the deployed app.'
  )
}

export const API_BASE_URL = apiBase || 'http://localhost:8000'