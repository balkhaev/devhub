import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sleep } from "bun";
import { primaryCheckout } from "./checkouts";
import { clientToken, requestHub } from "./client";
import {
	type Catalogue,
	canonicalProjectFolder,
	loadCatalogue,
	loadManifest,
	type ProjectConfig,
} from "./config";
import { Coolify, type ProdDeployment, type ProdProject } from "./coolify";
import { type CreateJob, isTemplate } from "./create";
import { type HubView, samePath } from "./hub";
import { ensureHub } from "./open";
import { formatTidy, machineTidy } from "./tidy";

const ROOT = primaryCheckout(resolve(dirname(import.meta.dir)));
const HELP = `devhub — управление локальной разработкой
  bun run hub list                      список проектов и сервисов
  bun run hub check                     проверить все devhub.json
  bun run hub status                    состояние процессов
  bun run hub start project/service     запустить через пульт
  bun run hub start project             запустить сервисы проекта
  bun run hub stop project[/service]    остановить процессы пульта
  bun run hub restart project/service   перезапустить процесс пульта
  bun run hub reload                    перезапустить сам пульт через трей: он перечитает devhub.json,
                                        серверы проектов продолжают работать
  bun run hub start --project PATH --script dev[:name]
  bun run hub logs project/service [--lines N]   последние строки лога
  bun run hub attach project/service    запустить и следить за логом (для превью агентов)
  bun run hub create bts|python|game2d NAME [--base-dir PATH] [--description TEXT] [--no-web]
                                        создать проект и подключить его к пульту
  bun run hub prod [project] [--logs] [--lines N] [--json]
                                        что работает в проде (Coolify)
  bun run hub tidy [project] [--apply [--kill] | --idle] [--json]
                                        что осталось после задач в code, worktrees и data;
                                        --apply убирает слитые ветки, записи без папок и пустые
                                        папки; --kill завершает процессы, которые держат такую папку;
                                        --idle убирает только пустые папки, которыми не пользовались
                                        сутки, вместе с их процессами (это же раз в час делает пульт)

Проекты хранят dev-команды в devhub.json. Production запускается собственными start/deploy-командами.
`;

export function scriptTargets(
	project: ProjectConfig,
	script: string
): string[] {
	const targets = project.launch[script];
	if (!targets) {
		throw new Error(
			`${project.id}: команда ${script} не зарегистрирована в devhub.json`
		);
	}
	return [
		...new Set(
			targets.map((target) =>
				target.includes("/") ? target : `${project.id}/${target}`
			)
		),
	];
}

interface Arguments {
	action: string;
	apply: boolean;
	baseDir?: string;
	description?: string;
	idle: boolean;
	json: boolean;
	kill: boolean;
	lines: number;
	logs: boolean;
	project?: string;
	script?: string;
	targets: string[];
	web: boolean;
}

const DEFAULT_LINES = 80;
const FOLLOW_MS = 700;
const CREATE_POLL_MS = 1000;

const FLAGS: Record<string, (parsed: Arguments) => void> = {
	"--apply": (parsed) => {
		parsed.apply = true;
	},
	"--idle": (parsed) => {
		parsed.idle = true;
	},
	"--json": (parsed) => {
		parsed.json = true;
	},
	"--kill": (parsed) => {
		parsed.kill = true;
	},
	"--logs": (parsed) => {
		parsed.logs = true;
	},
	"--no-web": (parsed) => {
		parsed.web = false;
	},
};
const VALUES: Record<string, (parsed: Arguments, value: string) => void> = {
	"--base-dir": (parsed, value) => {
		parsed.baseDir = value;
	},
	"--description": (parsed, value) => {
		parsed.description = value;
	},
	"--lines": (parsed, value) => {
		parsed.lines = Number(value);
		if (!(Number.isInteger(parsed.lines) && parsed.lines > 0)) {
			throw new Error("--lines: положительное число");
		}
	},
	"--project": (parsed, value) => {
		parsed.project = value;
	},
	"--script": (parsed, value) => {
		parsed.script = value;
	},
};

export function parseArguments(args: string[]): Arguments {
	const parsed: Arguments = {
		action: args[0] ?? "help",
		apply: false,
		idle: false,
		json: false,
		kill: false,
		lines: DEFAULT_LINES,
		logs: false,
		targets: [],
		web: true,
	};
	for (let index = 1; index < args.length; index += 1) {
		const value = args[index] ?? "";
		const flag = FLAGS[value];
		const option = VALUES[value];
		if (flag) {
			flag(parsed);
		} else if (option) {
			index += 1;
			const next = args[index];
			if (!next || next.startsWith("--")) {
				throw new Error(`после ${value} нужно значение`);
			}
			option(parsed, next);
		} else if (value.startsWith("-")) {
			throw new Error(
				`неизвестный параметр ${value}; dev-параметры задаются в devhub.json`
			);
		} else {
			parsed.targets.push(value);
		}
	}
	validateRouting(parsed);
	return parsed;
}

function validateRouting(parsed: Arguments): void {
	if (Boolean(parsed.project) !== Boolean(parsed.script)) {
		throw new Error("--project и --script нужно задавать вместе");
	}
	if (parsed.project && parsed.targets.length) {
		throw new Error("укажите сервисы либо --project/--script");
	}
	if (parsed.apply && parsed.action !== "tidy") {
		throw new Error("--apply относится только к tidy");
	}
	if (parsed.kill && !(parsed.apply && parsed.action === "tidy")) {
		throw new Error("--kill относится только к tidy --apply");
	}
	if (parsed.idle && (parsed.apply || parsed.action !== "tidy")) {
		throw new Error("--idle относится только к tidy и не сочетается с --apply");
	}
	const reloadsWithOptions =
		parsed.targets.length ||
		parsed.project ||
		parsed.baseDir ||
		parsed.description ||
		parsed.json ||
		parsed.logs ||
		!parsed.web ||
		parsed.lines !== DEFAULT_LINES;
	if (parsed.action === "reload" && reloadsWithOptions) {
		throw new Error(
			"reload перезапускает весь пульт и не принимает параметров"
		);
	}
}

function printCatalogue(catalogue: Catalogue, options: Arguments): void {
	if (options.json) {
		process.stdout.write(`${JSON.stringify(catalogue, null, 2)}\n`);
	} else if (options.action === "check") {
		process.stdout.write(
			`Каталог исправен: ${catalogue.projects.length} проектов, ${catalogue.projects.reduce((count, project) => count + project.services.length, 0)} сервисов\n`
		);
	} else {
		for (const project of catalogue.projects) {
			process.stdout.write(`${project.id} · ${project.path}\n`);
			for (const service of project.services) {
				process.stdout.write(
					`  ${project.id}/${service.id}${service.port ? ` :${service.port}` : ""} · ${service.command ?? "подчинённый сервис"}\n`
				);
			}
		}
	}
}

export async function resolveTargets(
	catalogue: Catalogue,
	options: Arguments
): Promise<string[]> {
	let { targets } = options;
	if (options.project && options.script) {
		const manifest = await loadManifest(
			canonicalProjectFolder(catalogue, options.project)
		);
		const known = catalogue.projects.find(
			(project) => project.id === manifest.id
		);
		if (
			!(
				known &&
				samePath(
					// biome-ignore lint/suspicious/noTemplateCurlyInString: machine catalogue placeholder
					resolve(known.path.replaceAll("${code}", catalogue.code)),
					manifest.path
				)
			)
		) {
			throw new Error(
				`${manifest.path} не зарегистрирован: добавьте его родительскую папку в discover в ${join(ROOT, "services.json")}`
			);
		}
		// Worktree manifests may have old project ids or old launch maps; the stage owns both.
		targets = scriptTargets(known, options.script);
	}
	if (options.action !== "status" && targets.length === 0) {
		throw new Error("укажите проект или проект/сервис");
	}
	validateTargets(catalogue, targets, options.action);
	return targets;
}

function validateTargets(
	catalogue: Catalogue,
	targets: string[],
	action: string
): void {
	for (const target of targets) {
		const [projectId, serviceId, extra] = target.split("/");
		const project = catalogue.projects.find((entry) => entry.id === projectId);
		if (
			!project ||
			extra ||
			(serviceId &&
				!project.services.some((service) => service.id === serviceId))
		) {
			throw new Error(`нет проекта или сервиса ${target}`);
		}
		if (action === "restart" && !serviceId) {
			throw new Error("для restart укажите проект/сервис");
		}
	}
}

function printStatus(state: HubView, asJson: boolean): void {
	if (asJson) {
		process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
	} else {
		for (const service of state.projects.flatMap(
			(project) => project.services
		)) {
			process.stdout.write(
				`${service.key}\t${service.status}${service.pid ? `\tPID ${service.pid}` : ""}\n`
			);
		}
	}
}

const logFile = (target: string): string =>
	join(ROOT, ".logs", `${target.replace("/", "-")}.log`);

/** The last `count` lines of a service's log. */
export async function lastLines(file: string, count: number): Promise<string> {
	if (!existsSync(file)) {
		return "";
	}
	const { size } = await stat(file);
	const length = Math.min(size, Math.max(64 * 1024, count * 400));
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split("\n");
		if (length < size) {
			lines.shift();
		}
		if (lines.at(-1) === "") {
			lines.pop();
		}
		return lines.slice(-count).join("\n");
	} finally {
		await handle.close();
	}
}

function serviceTarget(options: Arguments): string {
	const [target] = options.targets;
	if (!target?.includes("/") || options.targets.length > 1) {
		throw new Error(`${options.action}: укажите один проект/сервис`);
	}
	return target;
}

/** Follow the log for the browser pane of an agent: the service itself stays DevHub's. */
async function follow(target: string, lines: number): Promise<never> {
	const file = logFile(target);
	const tail = await lastLines(file, lines);
	if (tail) {
		process.stdout.write(`${tail}\n`);
	}
	let offset = existsSync(file) ? (await stat(file)).size : 0;
	for (;;) {
		// biome-ignore lint/performance/noAwaitInLoops: one log file followed in order
		await sleep(FOLLOW_MS);
		if (!existsSync(file)) {
			continue;
		}
		const { size } = await stat(file);
		if (size < offset) {
			offset = 0;
		}
		if (size > offset) {
			const handle = await open(file, "r");
			try {
				const buffer = Buffer.alloc(size - offset);
				await handle.read(buffer, 0, buffer.length, offset);
				process.stdout.write(buffer);
			} finally {
				await handle.close();
			}
			offset = size;
		}
	}
}

async function hubJson(
	address: string,
	path: string,
	token: string,
	body?: unknown
): Promise<unknown> {
	const response = await fetch(new URL(path, address), {
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: {
			"Content-Type": "application/json",
			"x-devhub-client": token,
		},
		method: body === undefined ? "GET" : "POST",
		signal: AbortSignal.timeout(60_000),
	});
	const result = (await response.json()) as { error?: string };
	if (!response.ok) {
		throw new Error(result.error ?? `Пульт ответил HTTP ${response.status}`);
	}
	return result;
}

async function create(options: Arguments): Promise<void> {
	const [template, name, extra] = options.targets;
	if (!(isTemplate(template) && name) || extra) {
		throw new Error("create bts|python|game2d NAME");
	}
	const address = await ensureHub();
	const token = await clientToken(ROOT);
	const started = (await hubJson(address, "/api/create", token, {
		baseDir: options.baseDir,
		description: options.description,
		name,
		template,
		web: options.web,
	})) as { result: CreateJob };
	let shown = 0;
	for (;;) {
		// biome-ignore lint/performance/noAwaitInLoops: one job followed until it ends
		const job = (await hubJson(
			address,
			`/api/create/${started.result.id}`,
			token
		)) as CreateJob;
		process.stdout.write(job.log.slice(shown));
		shown = job.log.length;
		if (job.status === "done") {
			process.stdout.write(
				`${job.path} · ${address}#/projects/${name}/manage\n`
			);
			return;
		}
		if (job.status === "failed") {
			throw new Error(job.error ?? "создание не удалось");
		}
		await sleep(CREATE_POLL_MS);
	}
}

function printProd(project: ProdProject): void {
	process.stdout.write(
		`${project.id} · Coolify: ${project.coolifyProjects.join(", ") || "—"}\n`
	);
	for (const app of project.applications) {
		process.stdout.write(
			`  ${app.name}\t${app.status.raw}\t${app.domains.join(" ") || "без домена"}\t${app.commit?.slice(0, 7) ?? ""}\t${app.uuid}\n`
		);
	}
	for (const resource of project.resources) {
		process.stdout.write(
			`  ${resource.kind}: ${resource.name}\t${resource.status.raw}\n`
		);
	}
}

function deploymentSummary(deployment: ProdDeployment): string {
	return [
		deployment.status,
		deployment.commit?.slice(0, 7),
		deployment.createdAt,
		deployment.finishedAt && `завершён ${deployment.finishedAt}`,
		deployment.message,
	]
		.filter(Boolean)
		.join(" · ");
}

const LOG_ERROR_LINE_BREAK = /\s*[\r\n]+\s*/g;

function logReadError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.replace(LOG_ERROR_LINE_BREAK, " ");
}

/** Each application's recent deployments and log lines. */
export async function printLogs(
	coolify: Pick<Coolify, "deployments" | "deploymentLogs" | "logs">,
	project: ProdProject,
	lines: number,
	write: (text: string) => void = (text) => process.stdout.write(text)
): Promise<void> {
	for (const app of project.applications) {
		write(`\n== ${app.name}\n`);
		let latest: ProdDeployment | undefined;
		try {
			// biome-ignore lint/performance/noAwaitInLoops: keep each application's output together
			const deployments = await coolify.deployments(app.uuid, 3);
			[latest] = deployments;
			if (latest) {
				write(`  деплой ${deploymentSummary(latest)}\n`);
			}
			for (const previous of deployments.slice(1, 3)) {
				write(`  ранее ${deploymentSummary(previous)}\n`);
			}
		} catch (error) {
			write(`  история деплоев недоступна: ${logReadError(error)}\n`);
		}
		if (latest && latest.status !== "finished") {
			write(`--- лог деплоя ${latest.uuid} (${latest.status}) ---\n`);
			try {
				const log = await coolify.deploymentLogs(app.uuid, latest.uuid, lines);
				write(`${log || "лог пока пуст"}\n`);
			} catch (error) {
				write(`  лог деплоя недоступен: ${logReadError(error)}\n`);
			}
		}
		try {
			const log = await coolify.logs(app.uuid, lines);
			write(`--- лог контейнера ---\n${log}\n`);
		} catch (error) {
			write(`  лог контейнера недоступен: ${logReadError(error)}\n`);
		}
	}
}

async function prod(catalogue: Catalogue, options: Arguments): Promise<void> {
	const coolify = new Coolify(() => catalogue);
	const view = await coolify.view(true);
	if (!view.configured) {
		throw new Error(
			"Coolify не настроен: добавьте coolify.url в services.json"
		);
	}
	if (view.error) {
		throw new Error(view.error);
	}
	const [id] = options.targets;
	const projects = id
		? view.projects.filter((project) => project.id === id)
		: view.projects;
	if (id && !catalogue.projects.some((project) => project.id === id)) {
		throw new Error(`нет проекта ${id}`);
	}
	if (options.json) {
		process.stdout.write(
			`${JSON.stringify(id ? (projects[0] ?? null) : view, null, 2)}\n`
		);
		return;
	}
	if (id && projects.length === 0) {
		process.stdout.write(`${id}: в Coolify ничего не найдено\n`);
		return;
	}
	for (const project of projects) {
		printProd(project);
		if (!options.logs) {
			continue;
		}
		// biome-ignore lint/performance/noAwaitInLoops: projects are printed in order
		await printLogs(coolify, project, options.lines);
	}
	if (!id && view.unmatched.length) {
		process.stdout.write(
			`без проекта в пульте: ${view.unmatched.map((app) => app.name).join(", ")}\n`
		);
	}
}

async function logs(catalogue: Catalogue, options: Arguments): Promise<void> {
	const target = serviceTarget(options);
	validateTargets(catalogue, [target], options.action);
	process.stdout.write(`${await lastLines(logFile(target), options.lines)}\n`);
}

async function attach(catalogue: Catalogue, options: Arguments): Promise<void> {
	const target = serviceTarget(options);
	validateTargets(catalogue, [target], options.action);
	const address = await ensureHub(catalogue.port);
	await requestHub(
		address,
		`/api/services/${target}/start`,
		await clientToken(ROOT),
		true
	);
	process.stdout.write(
		`${target}: работает в DevHub · ${address} · Ctrl+C отключает только этот вывод\n`
	);
	await follow(target, options.lines);
}

function tidy(catalogue: Catalogue, options: Arguments): Promise<void> {
	const [project, extra] = options.targets;
	if (extra) {
		throw new Error("tidy: укажите один проект или ни одного");
	}
	const report = machineTidy(catalogue, {
		apply: options.apply,
		idle: options.idle,
		kill: options.kill,
		project,
		self: ROOT,
	});
	if (project && !(report.projects.length || report.skipped.length)) {
		throw new Error(`нет проекта ${project}`);
	}
	process.stdout.write(
		options.json ? `${JSON.stringify(report, null, 2)}\n` : formatTidy(report)
	);
	return Promise.resolve();
}

export interface ReloadSteps {
	now: () => number;
	/** Asks the tray to restart the hub; returns at once. */
	signal: () => void;
	/** The running hub's start time, as `/api/state` reports it; rejects while no hub answers. */
	started: () => Promise<number>;
	wait: (ms: number) => Promise<void>;
}

const RELOAD_POLL_MS = 500;
const RELOAD_TIMEOUT_MS = 90_000;

/** Restarts the hub and resolves its new start time once a hub of a later run answers. */
export async function reloadHub(
	steps: ReloadSteps,
	timeoutMs = RELOAD_TIMEOUT_MS
): Promise<number> {
	const before = await steps.started();
	steps.signal();
	const deadline = steps.now() + timeoutMs;
	while (steps.now() < deadline) {
		// biome-ignore lint/performance/noAwaitInLoops: polling waits for the next hub run
		await steps.wait(RELOAD_POLL_MS);
		// The hub is away for a moment while it restarts.
		const current = await steps.started().catch(() => null);
		if (current !== null && current !== before) {
			return current;
		}
	}
	throw new Error(
		`пульт не перезапустился за ${Math.round(timeoutMs / 1000)} с: проверьте трей «Пульт»`
	);
}

/** The tray owns the hub's life: its `--restart` asks the running tray to restart only the hub. */
async function reload(catalogue: Catalogue): Promise<void> {
	const tray = join(ROOT, "tray", "bin", "Пульт.exe");
	if (process.platform !== "win32" || !existsSync(tray)) {
		throw new Error(
			`пульт перезапускается через трей Windows, а его программы нет: ${tray} (bun run tray:install)`
		);
	}
	const address = await ensureHub(catalogue.port);
	await reloadHub({
		now: Date.now,
		signal: () => {
			// Without a running tray this copy becomes the tray and stays: never wait for it.
			spawn(tray, ["--restart"], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			}).unref();
		},
		started: async () =>
			((await requestHub(address, "/api/state", "")) as HubView).hub,
		wait: sleep,
	});
	process.stdout.write(
		`пульт перезапущен · ${address}; серверы проектов продолжают работать\n`
	);
}

/** Commands beyond the process actions: they do not resolve launch targets. */
const COMMANDS: Record<
	string,
	(catalogue: Catalogue, options: Arguments) => Promise<void>
> = {
	attach,
	create: (_catalogue, options) => create(options),
	logs,
	prod,
	reload: (catalogue) => reload(catalogue),
	tidy,
};

export async function main(args = process.argv.slice(2)): Promise<void> {
	const options = parseArguments(args);
	if (["help", "--help", "-h"].includes(options.action)) {
		process.stdout.write(HELP);
		return;
	}
	const catalogue = await loadCatalogue(join(ROOT, "services.json"));
	if (["list", "check"].includes(options.action)) {
		printCatalogue(catalogue, options);
		return;
	}
	const command = COMMANDS[options.action];
	if (command) {
		return command(catalogue, options);
	}
	if (!["status", "start", "stop", "restart"].includes(options.action)) {
		throw new Error(`неизвестное действие ${options.action}\n${HELP}`);
	}
	const targets = await resolveTargets(catalogue, options);
	const address = await ensureHub(catalogue.port);
	if (options.action === "status") {
		// Reading state needs no client token: protecting its file costs Windows tools on every call.
		printStatus(
			(await requestHub(address, "/api/state", "")) as HubView,
			options.json
		);
		return;
	}
	const token = await clientToken(ROOT);
	for (const target of targets) {
		const path = target.includes("/")
			? `services/${target}`
			: `projects/${target}`;
		// biome-ignore lint/performance/noAwaitInLoops: a launch group starts in dependency order
		await requestHub(address, `/api/${path}/${options.action}`, token, true);
		process.stdout.write(
			`${target}: ${options.action} — готово · ${address}\n`
		);
	}
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		process.stderr.write(`devhub: ${(error as Error).message}\n`);
		process.exitCode = 1;
	});
}
