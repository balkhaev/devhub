const BUN =
	/^\s*(?:"(?:[^"\r\n]*[\\/])?bun(?:\.exe)?"|(?:[^\s"&|<>]*[\\/])?bun(?:\.exe)?)(?=[ \t])/i;
const BUN_OPTIONS =
	/^(?:[ \t]+--[\w-]+(?:=[^\s"'&|<>]+)?(?=[ \t&|<>]|$))*(?:[ \t]+run(?=[ \t]|$)(?:[ \t]+--[\w-]+(?:=[^\s"'&|<>]+)?(?=[ \t&|<>]|$))*)?/;
const HOT = /(^|[ \t])--hot(?=[ \t&|<>]|$)/g;

/** Use a fresh process on file changes so the old module's workers and pools are released. */
export function bunWatchCommand(
	command: string,
	allowHot: string | undefined,
	hubAllowHot = process.env.DEVHUB_ALLOW_BUN_HOT
): string {
	const executable = BUN.exec(command)?.[0];
	if (!executable || allowHot === "1" || hubAllowHot === "1") {
		return command;
	}
	const args = command.slice(executable.length);
	const options = BUN_OPTIONS.exec(args)?.[0] ?? "";
	return (
		executable + options.replace(HOT, "$1--watch") + args.slice(options.length)
	);
}
