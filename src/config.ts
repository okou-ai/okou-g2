export const API_BASE_URL = 'https://api.okou.ai'
export const MCP_URL = API_BASE_URL + '/mcp'
export const OAUTH_ISSUER = 'https://clerk.okou.ai'
export const DEVICE_CLIENT_ID = 'gglCdwYgeNKmJxdj'
export const CHAT_SCOPES = ['user:org:read', 'okou:chat:read', 'okou:chat:send']
export const CANCEL_SCOPE = 'okou:run:cancel'
export const DEVICE_SCOPE = ['openid', 'profile', 'offline_access', ...CHAT_SCOPES, CANCEL_SCOPE].join(' ')
export const AUDIO_SAMPLE_RATE = 16_000
