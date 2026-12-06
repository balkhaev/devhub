import type { ProcessInfo } from "./probes";

export const MEMORY_MIB = 1024 ** 2;
export const MEMORY_RESTART_COOLDOWN_MS = 60_000;
const DEFAULT_MEMORY_MB = 6144;

export function defaultMemoryLimitMb(value: string | undefined): number {
	const limit = Number(value);
	return Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_MEMORY_MB;
}

/** Index one snapshot for all managed trees, rejecting stale parent PIDs when creation times are known. */
export function processTreeMemory(info: Map<number, ProcessInfo>) {
	const children = new Map<number, ProcessInfo[]>();
	for (const child of info.values()) {
		const parent = info.get(child.parent);
		if (
			!parent ||
			(parent.created && child.created && parent.created > child.created)
		) {
			continue;
		}
		const siblings = children.get(parent.pid) ?? [];
		siblings.push(child);
		children.set(parent.pid, siblings);
	}
	return (pid: number): number => {
		const root = info.get(pid);
		if (!root) {
			return 0;
		}
		const pending = [root];
		const seen = new Set<number>();
		let bytes = 0;
		for (const entry of pending) {
			if (seen.has(entry.pid)) {
				continue;
			}
			seen.add(entry.pid);
			bytes += entry.memoryBytes ?? 0;
			pending.push(...(children.get(entry.pid) ?? []));
		}
		return bytes;
	};
}
