import { expect, test } from "bun:test";
import type { ProcessInfo } from "../src/probes";
import { defaultMemoryLimitMb, processTreeMemory } from "../src/service-memory";

test("sums memory across the owner and every descendant while excluding other trees", () => {
	const entries: ProcessInfo[] = [
		{
			command: "",
			created: "20",
			memoryBytes: 10,
			name: "cmd",
			parent: 0,
			pid: 1,
		},
		{
			command: "",
			created: "21",
			memoryBytes: 20,
			name: "bun",
			parent: 1,
			pid: 2,
		},
		{
			command: "",
			created: "23",
			memoryBytes: 30,
			name: "node",
			parent: 2,
			pid: 3,
		},
		{ command: "", created: "24", name: "helper", parent: 2, pid: 4 },
		{
			command: "",
			created: "10",
			memoryBytes: 400,
			name: "stale child",
			parent: 1,
			pid: 5,
		},
		{ command: "", memoryBytes: 500, name: "unrelated", parent: 0, pid: 6 },
		{ command: "", memoryBytes: 40, name: "python", parent: 4, pid: 7 },
	];
	const bytes = processTreeMemory(
		new Map(entries.map((entry) => [entry.pid, entry]))
	);
	expect(bytes(1)).toBe(100);
	expect(bytes(2)).toBe(90);
	expect(bytes(6)).toBe(500);
	expect(bytes(999)).toBe(0);
});

test("uses the hub limit override only when it is a positive integer", () => {
	expect(defaultMemoryLimitMb("8192")).toBe(8192);
	for (const malformed of [
		undefined,
		"",
		"0",
		"-1",
		"6.5",
		"Infinity",
		"bad",
	]) {
		expect(defaultMemoryLimitMb(malformed)).toBe(6144);
	}
});
