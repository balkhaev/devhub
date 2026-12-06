import { expect, test } from "bun:test";
import { bunWatchCommand } from "../src/bun-watch";

test("switches Bun hot reload to process restart while preserving paths and spacing", () => {
	for (const [command, expected] of [
		["bun --hot src/index.ts", "bun --watch src/index.ts"],
		["bun run --hot src/index.ts", "bun run --watch src/index.ts"],
		["bun --hot run src/index.ts", "bun --watch run src/index.ts"],
		[" Bun.Exe\trun\t--hot", " Bun.Exe\trun\t--watch"],
		[
			"./tools/bun --smol --hot src/index.ts",
			"./tools/bun --smol --watch src/index.ts",
		],
		[
			'"C:/Local Tools/bun.exe" run --hot "src/--hot.ts"',
			'"C:/Local Tools/bun.exe" run --watch "src/--hot.ts"',
		],
	] as const) {
		expect(bunWatchCommand(command, undefined, "")).toBe(expected);
	}
});

test("preserves script arguments, shell literals and other executable names", () => {
	for (const command of [
		"python --hot src/index.py",
		"echo bun --hot src/index.ts",
		"notbun --hot src/index.ts",
		"bunx --hot src/index.ts",
		"bun run src/--hot.ts --hot",
		"bun run dev --hot",
		"bun run -- --hot src/index.ts",
		"bun run --hot=1 --hotter src/index.ts",
		"bun run --mode=--hot src/index.ts",
		'bun run "text --hot here"',
		"bun run dev && echo --hot",
	]) {
		expect(bunWatchCommand(command, undefined, "")).toBe(command);
	}
});

test("allows hot reload when either the hub or the service opts in", () => {
	const command = "bun run --hot src/index.ts";
	expect(bunWatchCommand(command, "1", "")).toBe(command);
	expect(bunWatchCommand(command, "0", "1")).toBe(command);
	expect(bunWatchCommand(command, "true", "0")).toContain("--watch");
});
