/**
 * Where JaraWork's proof validator and tracker page live. A public address, so it may be set with VITE_VALIDATOR_URL;
 * it defaults to the live validator service.
 */
const configured = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_VALIDATOR_URL
export const VALIDATOR_URL = (configured !== undefined && configured.trim() !== '' ? configured.trim() : 'https://jarawork-agent.onrender.com').replace(/\/+$/, '')
