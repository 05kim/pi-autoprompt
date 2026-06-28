export const createAgentSession = undefined;
export class DefaultResourceLoader {}
export function getAgentDir() {
	return "";
}
export const SessionManager = {
	inMemory() {
		return { newSession() {} };
	},
};
export const SettingsManager = {
	inMemory(value?: unknown) {
		return value ?? {};
	},
};
export type ExtensionAPI = unknown;
export type ExtensionContext = unknown;
