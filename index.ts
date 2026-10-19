// omp-agent-bridge：把外部编码代理 CLI 作为 omp 可双向沟通的后台子代理。当前接入 Codex CLI。
// 由本扩展启动 `codex app-server`（JSON-RPC over stdio），把 Codex 会话作为 omp 的后台子代理：
// - omp 侧工具：codex_start / codex_send / codex_stop / codex_status
// - Codex 侧动态工具：ask_omp（由 omp 主会话模型带着当前对话上下文回答）
// - Codex 每轮结束后，结果以 aside 消息送回 omp 对话。
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type Json = Record<string, unknown>;
type Sandbox = "read-only" | "workspace-write";
type CodexProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface CodexSession {
	threadId: string;
	cwd: string;
	sandbox: Sandbox;
	status: "running" | "completed" | "interrupted" | "failed";
	activeTurnId?: string;
	lastMessage: string;
	error?: string;
	files: Set<string>;
}

const MESSAGE_TYPE = "agent-bridge";

const ASK_OMP_TOOL = {
	type: "function",
	name: "ask_omp",
	description: [
		"向 omp 提问。omp 是把这个任务派给你的主代理，它和用户的完整对话上下文只在 omp 那里，你看不到。",
		"当完成任务需要的信息只可能存在于那段对话里（用户的意图、之前的决定、约束、偏好、omp 已经查到的事实）时，用它提问。",
		"omp 的模型会读取它当前的完整对话后回答，回答以文本形式返回给你；回答时它不能运行工具，所以不能替你查文件或执行命令。",
		"把问题写完整、可独立理解，说明你在做什么以及为什么需要这个信息。",
	].join(""),
	inputSchema: {
		type: "object",
		properties: { question: { type: "string", description: "完整、可独立理解的问题。" } },
		required: ["question"],
		additionalProperties: false,
	},
};

const DEVELOPER_INSTRUCTIONS = [
	"你是 omp（另一个编码代理）派出的子代理。omp 负责和用户沟通并统筹任务，你负责完成 omp 交给你的具体任务。",
	"你的每一轮最终回复会原样送回 omp，作为你的工作结果；请在最终回复里写清做了什么、结果如何、改了哪些文件、还有什么没完成。",
	"omp 可能在你工作途中插入补充说明或调整要求，收到时按最新要求继续。",
	"你可以用 ask_omp 工具向 omp 提问，用于获取只存在于 omp 和用户对话里的信息。",
].join("\n");

// 把 JSON 值收窄为对象；协议数据来自子进程输出，按字段逐个校验类型。
function asObject(value: unknown): Json | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function textInput(text: string) {
	return [{ type: "text", text, text_elements: [] }];
}

export default function codexBridge(pi: ExtensionAPI) {
	const z = pi.zod;
	const sessions = new Map<string, CodexSession>();
	let latestCtx: ExtensionContext | undefined;

	// ---------- app-server 进程与 JSON-RPC ----------
	let proc: CodexProcess | undefined;
	let ready: Promise<void> | undefined;
	let nextId = 0;
	const pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
	// 当前 app-server 进程里已加载的 thread；进程重启后需要 thread/resume 重新加载
	const loadedThreads = new Set<string>();

	const notifyOmp = (content: string, deliverAs: "aside" | "nextTurn") => {
		try {
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content, display: true, attribution: "agent" },
				deliverAs === "aside" ? { deliverAs, triggerTurn: true } : { deliverAs },
			);
		} catch (err) {
			pi.logger.warn(`agent-bridge: sendMessage failed: ${String(err)}`);
		}
	};

	const write = (msg: Json) => {
		if (!proc) throw new Error("codex app-server is not running");
		proc.stdin.write(`${JSON.stringify(msg)}\n`);
		proc.stdin.flush();
	};

	const request = (method: string, params: Json): Promise<Json> => {
		const id = ++nextId;
		const { promise, resolve, reject } = Promise.withResolvers<Json>();
		pending.set(id, { resolve, reject });
		try {
			write({ id, method, params });
		} catch (err) {
			pending.delete(id);
			reject(err instanceof Error ? err : new Error(String(err)));
		}
		return promise;
	};

	const respond = (id: unknown, result: Json) => write({ id, result });

	const ensureServer = async (): Promise<void> => {
		if (ready) return ready;
		const child = Bun.spawn(["codex", "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		proc = child;
		void readLoop(child);
		void new Response(child.stderr).text().then((t) => {
			if (t.trim()) pi.logger.debug(`codex app-server stderr: ${t.slice(-2000)}`);
		});
		void child.exited.then((code) => onServerExit(child, code));
		ready = (async () => {
			await request("initialize", {
				clientInfo: { name: "omp-agent-bridge", version: "1.0.0" },
				// 动态工具（dynamicTools）属于 experimental API，必须显式开启
				capabilities: { experimentalApi: true, requestAttestation: false },
			});
			write({ method: "initialized" });
		})();
		ready.catch(() => {
			ready = undefined;
		});
		return ready;
	};

	const onServerExit = (child: CodexProcess, code: number) => {
		if (proc !== child) return;
		proc = undefined;
		ready = undefined;
		loadedThreads.clear();
		for (const p of pending.values()) p.reject(new Error(`codex app-server exited (code ${code})`));
		pending.clear();
		const running = [...sessions.values()].filter((s) => s.status === "running");
		for (const s of running) {
			s.status = "failed";
			s.activeTurnId = undefined;
			s.error = `codex app-server exited (code ${code})`;
		}
		if (running.length > 0)
			notifyOmp(
				`[Codex] app-server 进程意外退出（code ${code}），运行中的会话已中断：${running.map((s) => s.threadId).join(", ")}。可用 codex_send 续接这些会话。`,
				"aside",
			);
	};

	const readLoop = async (child: CodexProcess) => {
		const decoder = new TextDecoder();
		let buf = "";
		try {
			for await (const chunk of child.stdout) {
				buf += decoder.decode(chunk, { stream: true });
				let nl = buf.indexOf("\n");
				while (nl >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (line) dispatch(line);
					nl = buf.indexOf("\n");
				}
			}
		} catch (err) {
			pi.logger.warn(`agent-bridge: read loop ended: ${String(err)}`);
		}
	};

	const dispatch = (line: string) => {
		let msg: Json | undefined;
		try {
			msg = asObject(JSON.parse(line));
		} catch {
			return;
		}
		if (!msg) return;
		const method = asString(msg.method);
		const params = asObject(msg.params) ?? {};
		if (method === undefined) {
			// 对我方请求的响应
			const id = msg.id;
			const p = typeof id === "number" ? pending.get(id) : undefined;
			if (!p || typeof id !== "number") return;
			pending.delete(id);
			const error = asObject(msg.error);
			if (error) p.reject(new Error(asString(error.message) ?? "codex app-server error"));
			else p.resolve(asObject(msg.result) ?? {});
			return;
		}
		if (msg.id !== undefined) {
			void handleServerRequest(msg.id, method, params).catch((err) => {
				pi.logger.warn(`agent-bridge: server request ${method} failed: ${String(err)}`);
				try {
					write({ id: msg.id, error: { code: -32603, message: String(err) } });
				} catch {
					// 进程已退出
				}
			});
			return;
		}
		try {
			handleNotification(method, params);
		} catch (err) {
			pi.logger.warn(`agent-bridge: notification ${method} failed: ${String(err)}`);
		}
	};

	// ---------- Codex → omp ----------
	const handleNotification = (method: string, params: Json) => {
		const session = sessions.get(asString(params.threadId) ?? "");
		if (!session) return;
		const turn = asObject(params.turn);
		if (method === "turn/started") {
			session.status = "running";
			session.activeTurnId = asString(turn?.id);
			session.lastMessage = "";
			session.error = undefined;
			session.files.clear();
		} else if (method === "item/completed") {
			const item = asObject(params.item);
			const type = asString(item?.type);
			if (type === "agentMessage") session.lastMessage = asString(item?.text) ?? session.lastMessage;
			else if (type === "fileChange" && Array.isArray(item?.changes))
				for (const c of item.changes) {
					const p = asString(asObject(c)?.path);
					if (p) session.files.add(p);
				}
		} else if (method === "error" && params.willRetry === false) {
			session.error = asString(asObject(params.error)?.message);
		} else if (method === "turn/completed") {
			const status = asString(turn?.status);
			session.status = status === "completed" || status === "interrupted" ? status : "failed";
			session.activeTurnId = undefined;
			session.error = asString(asObject(turn?.error)?.message) ?? session.error;
			notifyOmp(formatTurnResult(session), "aside");
		}
	};

	const formatTurnResult = (s: CodexSession) => {
		const label = { running: "运行中", completed: "完成", interrupted: "已中断", failed: "失败" }[s.status];
		const lines = [`[Codex 会话 ${s.threadId} 本轮${label}]`];
		if (s.error) lines.push(`错误：${s.error}`);
		lines.push(s.lastMessage || "（Codex 没有给出最终回复）");
		lines.push(
			`— cwd: ${s.cwd} | sandbox: ${s.sandbox}` +
				(s.files.size ? ` | 补丁改动文件: ${[...s.files].join(", ")}` : ""),
		);
		return lines.join("\n");
	};

	const askOmp = async (threadId: string, question: string): Promise<{ text: string; ok: boolean }> => {
		const ctx = latestCtx;
		if (!ctx?.runEphemeralTurn) return { text: "omp 当前无法回答（宿主不支持附加问答）。请根据已有信息自行判断。", ok: false };
		try {
			const { replyText } = await ctx.runEphemeralTurn({
				promptText: [
					`[来自 Codex 子代理（会话 ${threadId}）的提问]`,
					"你是派出这个 Codex 子代理的主代理。请根据当前对话直接回答下面的问题，回答会原样返回给 Codex；不知道就明确说不知道。",
					"",
					question,
				].join("\n"),
				dedupeReply: false,
			});
			notifyOmp(`[Codex 会话 ${threadId} 提问] ${question}\n[omp 回答] ${replyText}`, "nextTurn");
			return { text: replyText, ok: true };
		} catch (err) {
			return { text: `omp 回答失败：${String(err)}。请根据已有信息自行判断。`, ok: false };
		}
	};

	const handleServerRequest = async (id: unknown, method: string, params: Json) => {
		const threadId = asString(params.threadId) ?? "unknown";
		switch (method) {
			case "item/tool/call": {
				const args = asObject(params.arguments);
				if (asString(params.tool) !== "ask_omp") {
					respond(id, { contentItems: [{ type: "inputText", text: `未知工具 ${String(params.tool)}` }], success: false });
					return;
				}
				const { text, ok } = await askOmp(threadId, asString(args?.question) ?? "");
				respond(id, { contentItems: [{ type: "inputText", text }], success: ok });
				return;
			}
			case "item/tool/requestUserInput": {
				const questions = Array.isArray(params.questions) ? params.questions.map(asObject) : [];
				const answers: Record<string, { answers: string[] }> = {};
				for (const q of questions) {
					const qid = asString(q?.id);
					if (!qid) continue;
					const options = Array.isArray(q?.options)
						? `\n可选项：${q.options.map((o) => asString(asObject(o)?.label) ?? "").join(" / ")}`
						: "";
					const { text } = await askOmp(threadId, `${asString(q?.question) ?? ""}${options}`);
					answers[qid] = { answers: [text] };
				}
				respond(id, { answers });
				return;
			}
			case "item/commandExecution/requestApproval":
			case "item/fileChange/requestApproval":
			case "execCommandApproval":
			case "applyPatchApproval": {
				const rejection = "权限只由启动时的 sandbox 决定，扩展不提供审批。";
				// 旧版审批请求用 ReviewDecision，新版 item/* 请求用 decline
				respond(id, { decision: method.startsWith("item/") ? "decline" : { denied: { rejection } } });
				notifyOmp(
					`[Codex 会话 ${threadId}] 请求审批（${method}），已按扩展策略拒绝：权限只由启动时的 sandbox 决定。需要更大权限时用新的 sandbox 重新 codex_start。`,
					"nextTurn",
				);
				return;
			}
			case "mcpServer/elicitation/request":
				respond(id, { action: "decline", content: null, _meta: null });
				return;
			default:
				write({ id, error: { code: -32601, message: `omp-agent-bridge does not handle ${method}` } });
		}
	};

	// ---------- omp → Codex ----------
	// 续接不在当前 app-server 进程里的会话。omp 重启后扩展不记得原会话的沙箱，由调用方指定，默认 read-only。
	const ensureThreadLoaded = async (threadId: string, sandboxForUnknown: Sandbox) => {
		await ensureServer();
		if (loadedThreads.has(threadId)) return;
		const known = sessions.get(threadId);
		const result = await request("thread/resume", {
			threadId,
			approvalPolicy: "never",
			sandbox: known?.sandbox ?? sandboxForUnknown,
			...(known ? { cwd: known.cwd } : {}),
		});
		loadedThreads.add(threadId);
		if (!known)
			sessions.set(threadId, {
				threadId,
				cwd: asString(result.cwd) ?? asString(asObject(result.thread)?.cwd) ?? "",
				sandbox: sandboxForUnknown,
				status: "completed",
				lastMessage: "",
				files: new Set(),
			});
	};

	const requireMain = (ctx: ExtensionContext) => {
		latestCtx = ctx;
		if (ctx.agent?.kind === "sub") throw new Error("Codex 工具只在 omp 主会话可用，子代理不能派出 Codex。");
	};

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
	});

	pi.on("session_shutdown", () => {
		proc?.kill();
	});

	// 参数 schema 必须先定义成常量：内联在 registerTool 里时 TypeScript 推断不出 params 类型。
	// optional() 放在 describe() 之后，否则字段会丢失可选标记。
	const startParams = z.object({
		prompt: z.string().describe("交给 Codex 的完整任务说明。"),
		cwd: z.string().describe("Codex 的工作目录，默认当前会话目录。").optional(),
		sandbox: z.enum(["read-only", "workspace-write"]).describe("默认 read-only。").optional(),
		model: z.string().describe("Codex 模型 id；不填用 ~/.codex/config.toml 的设置。").optional(),
		effort: z.enum(["low", "medium", "high", "xhigh"]).describe("推理强度；不填用 Codex 配置。").optional(),
	});
	const sendParams = z.object({
		session_id: z.string().describe("codex_start 返回的 session_id。"),
		message: z.string().describe("要发给 Codex 的内容。"),
		sandbox: z
			.enum(["read-only", "workspace-write"])
			.describe("只在续接本次 omp 会话之外启动的 Codex 会话时生效，默认 read-only；本次会话内启动的会话沿用原沙箱。")
			.optional(),
	});
	const stopParams = z.object({ session_id: z.string().describe("要中断的 session_id。") });
	const statusParams = z.object({ session_id: z.string().describe("不填则列出全部。").optional() });

	pi.registerTool({
		name: "codex_start",
		label: "Codex Start",
		loadMode: "essential",
		description: [
			"启动一个 OpenAI Codex CLI 子代理会话，在后台执行任务，立即返回 session_id，不等待完成。",
			"Codex 是独立的编码代理：使用它自己的工具、沙箱、~/.codex 配置和 skills，看不到这段对话，所以 prompt 里要写清目标、相关路径、约束和验收标准。",
			"Codex 每轮结束后，它的最终回复会作为消息自动送回这段对话（Codex 用补丁改动的文件会附在后面，用 shell 命令改的文件不在列表里）；在此之前你可以继续做别的事。",
			"Codex 工作中可以通过 ask_omp 向你提问，你的模型会根据当前对话自动回答，问答记录会出现在对话里。",
			"运行中用 codex_send 补充说明或追加任务，用 codex_stop 中断，用 codex_status 查看状态。",
			"sandbox 决定 Codex 的权限：read-only（默认）只能读和分析；workspace-write 可以修改 cwd 内的文件。启动后不再有审批流程。",
		].join(""),
		parameters: startParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			requireMain(ctx);
			await ensureServer();
			const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			const sandbox: Sandbox = params.sandbox ?? "read-only";
			const started = await request("thread/start", {
				cwd,
				sandbox,
				approvalPolicy: "never",
				...(params.model ? { model: params.model } : {}),
				developerInstructions: DEVELOPER_INSTRUCTIONS,
				dynamicTools: [ASK_OMP_TOOL],
			});
			const threadId = asString(asObject(started.thread)?.id);
			if (!threadId) throw new Error("codex app-server 没有返回 thread id");
			loadedThreads.add(threadId);
			sessions.set(threadId, { threadId, cwd, sandbox, status: "running", lastMessage: "", files: new Set() });
			const turn = await request("turn/start", {
				threadId,
				input: textInput(params.prompt),
				...(params.effort ? { effort: params.effort } : {}),
			});
			const session = sessions.get(threadId);
			if (session) session.activeTurnId ??= asString(asObject(turn.turn)?.id);
			return {
				content: [
					{
						type: "text",
						text: `Codex 会话已启动：session_id ${threadId}（cwd: ${cwd}，sandbox: ${sandbox}）。完成后结果会自动送回对话。`,
					},
				],
				details: { session_id: threadId, cwd, sandbox },
			};
		},
	});

	pi.registerTool({
		name: "codex_send",
		label: "Codex Send",
		loadMode: "essential",
		description: [
			"给 Codex 子代理会话发消息。",
			"会话正在运行时，消息插入当前这一轮，Codex 会立即按新内容调整；会话空闲时，在同一会话里开始新一轮（续接上下文）。",
			"也可以续接之前（包括 omp 重启前）的 Codex 会话：传入当时的 session_id 即可，这时用 sandbox 参数指定权限。结果同样会自动送回对话。",
		].join(""),
		parameters: sendParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			requireMain(ctx);
			await ensureThreadLoaded(params.session_id, params.sandbox ?? "read-only");
			const session = sessions.get(params.session_id);
			if (session?.activeTurnId) {
				await request("turn/steer", {
					threadId: params.session_id,
					expectedTurnId: session.activeTurnId,
					input: textInput(params.message),
				});
				return { content: [{ type: "text", text: `已插入 Codex 会话 ${params.session_id} 当前这一轮。` }] };
			}
			if (session) session.status = "running";
			await request("turn/start", { threadId: params.session_id, input: textInput(params.message) });
			return {
				content: [{ type: "text", text: `已在 Codex 会话 ${params.session_id} 开始新一轮，完成后结果会自动送回对话。` }],
			};
		},
	});

	pi.registerTool({
		name: "codex_stop",
		label: "Codex Stop",
		loadMode: "essential",
		description: "中断 Codex 子代理会话当前这一轮。会话保留，之后可以用 codex_send 继续。",
		parameters: stopParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			requireMain(ctx);
			const session = sessions.get(params.session_id);
			if (!session?.activeTurnId || !loadedThreads.has(params.session_id))
				return { content: [{ type: "text", text: `Codex 会话 ${params.session_id} 当前没有运行中的轮次。` }] };
			await request("turn/interrupt", { threadId: params.session_id, turnId: session.activeTurnId });
			return { content: [{ type: "text", text: `已请求中断 Codex 会话 ${params.session_id}。` }] };
		},
	});

	pi.registerTool({
		name: "codex_status",
		label: "Codex Status",
		loadMode: "essential",
		description: "查看本次 omp 会话里 Codex 子代理会话的状态、最后一条回复和改动文件。不传 session_id 时列出全部。",
		parameters: statusParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			requireMain(ctx);
			const list = params.session_id
				? [sessions.get(params.session_id)].filter((s): s is CodexSession => s !== undefined)
				: [...sessions.values()];
			const text = list.length ? list.map(formatTurnResult).join("\n\n") : "没有 Codex 会话记录。";
			return { content: [{ type: "text", text }] };
		},
	});
}
