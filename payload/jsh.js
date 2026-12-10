(function (root) {
	"use strict";

	const PROTO_VERSION = 1;
	const FEATURE_JS_SHELL = 8;
	const te = new TextEncoder();
	const td = new TextDecoder();

	function concat(parts) {
		let len = 0;
		for (const p of parts) len += p.length;
		const out = new Uint8Array(len);
		let off = 0;
		for (const p of parts) {
			out.set(p, off);
			off += p.length;
		}
		return out;
	}

	function varint(value) {
		let v = typeof value === "bigint" ? value : BigInt(Math.trunc(Number(value) || 0));
		if (v < 0n) v = BigInt.asUintN(64, v);
		const bytes = [];
		do {
			let b = Number(v & 0x7fn);
			v >>= 7n;
			if (v > 0n) b |= 0x80;
			bytes.push(b);
		} while (v > 0n);
		return new Uint8Array(bytes);
	}

	function tag(field, wire) {
		return varint((field << 3) | wire);
	}

	function fVar(field, val) {
		if (!val) return new Uint8Array(0);
		return concat([tag(field, 0), varint(val)]);
	}

	function fBytes(field, bytes) {
		return concat([tag(field, 2), varint(bytes.length), bytes]);
	}

	function fStr(field, str) {
		if (!str) return new Uint8Array(0);
		return fBytes(field, te.encode(str));
	}

	function encodeFrame(frame) {
		if (frame.hello) {
			const h = frame.hello;
			return fBytes(1, concat([
				fStr(1, h.hostname),
				fStr(2, h.username),
				fStr(3, h.os),
				fStr(4, h.arch),
				fVar(5, h.version),
				fStr(6, h.tags),
				fStr(7, h.token),
				fVar(8, h.features),
				fStr(9, h.runtime),
			]));
		}
		if (frame.openOk) {
			const o = frame.openOk;
			return fBytes(3, concat([fVar(1, o.channelId), fVar(2, o.pid)]));
		}
		if (frame.openError) {
			const o = frame.openError;
			return fBytes(4, concat([fVar(1, o.channelId), fStr(2, o.message)]));
		}
		if (frame.data) {
			return fBytes(5, concat([fVar(1, frame.data.channelId), fBytes(2, frame.data.data)]));
		}
		if (frame.close) {
			const c = frame.close;
			return fBytes(7, concat([fVar(1, c.channelId), fStr(2, c.reason), fVar(3, c.exitCode || 0)]));
		}
		if (frame.ping) return fBytes(8, fVar(1, frame.ping.nonce || 0));
		if (frame.pong) return fBytes(9, fVar(1, frame.pong.nonce || 0));
		if (frame.jsResult) {
			const r = frame.jsResult;
			return fBytes(25, concat([
				fVar(1, r.channelId),
				fVar(2, r.evalId),
				fStr(3, r.output),
				fStr(4, r.error),
				fVar(5, r.incomplete),
				fVar(6, r.ready),
			]));
		}
		return new Uint8Array(0);
	}

	function readVarint(buf, pos) {
		let shift = 0n;
		let value = 0n;
		let i = pos;
		while (i < buf.length) {
			const b = buf[i++];
			value |= BigInt(b & 0x7f) << shift;
			if ((b & 0x80) === 0) return { value, pos: i };
			shift += 7n;
			if (shift > 70n) throw new Error("varint overflow");
		}
		throw new Error("truncated varint");
	}

	function decodeFields(buf) {
		const fields = [];
		let pos = 0;
		while (pos < buf.length) {
			const key = readVarint(buf, pos);
			pos = key.pos;
			const field = Number(key.value >> 3n);
			const wire = Number(key.value & 7n);
			if (wire === 0) {
				const v = readVarint(buf, pos);
				pos = v.pos;
				fields.push({ field, wire, value: v.value });
			} else if (wire === 2) {
				const len = readVarint(buf, pos);
				pos = len.pos;
				const end = pos + Number(len.value);
				if (end > buf.length) throw new Error("truncated bytes");
				fields.push({ field, wire, value: buf.subarray(pos, end) });
				pos = end;
			} else if (wire === 1) {
				fields.push({ field, wire, value: buf.subarray(pos, pos + 8) });
				pos += 8;
			} else if (wire === 5) {
				fields.push({ field, wire, value: buf.subarray(pos, pos + 4) });
				pos += 4;
			} else {
				throw new Error("unsupported wire type " + wire);
			}
		}
		return fields;
	}

	function num(v) {
		return v ? Number(v) : 0;
	}

	function decodeFrame(buf) {
		const top = decodeFields(buf);
		if (!top.length) return null;
		const f = top[top.length - 1];
		const m = f.wire === 2 ? decodeFields(f.value) : [];
		const get = (n) => m.find((x) => x.field === n);
		const str = (n) => {
			const x = get(n);
			return x ? td.decode(x.value) : "";
		};
		const bytes = (n) => {
			const x = get(n);
			return x ? x.value : new Uint8Array(0);
		};
		const val = (n) => {
			const x = get(n);
			return x ? x.value : 0n;
		};

		switch (f.field) {
			case 2:
				return {
					openRequest: {
						channelId: num(val(1)),
						command: str(2),
						cols: num(val(3)) || 80,
						rows: num(val(4)) || 24,
					},
				};
			case 5:
				return { data: { channelId: num(val(1)), data: bytes(2) } };
			case 6:
				return { resize: { channelId: num(val(1)), cols: num(val(2)), rows: num(val(3)) } };
			case 7:
				return { close: { channelId: num(val(1)), reason: str(2), exitCode: num(val(3)) } };
			case 8:
				return { ping: { nonce: val(1) } };
			case 9:
				return { pong: { nonce: val(1) } };
			case 10:
				return { autoExec: { os: str(1), shell: str(2), script: bytes(3) } };
			case 24:
				return {
					jsEval: {
						channelId: num(val(1)),
						evalId: num(val(2)),
						code: str(3),
						reset: !!num(val(4)),
					},
				};
			default:
				return null;
		}
	}

	function normalizeServer(server) {
		let s = String(server || "").trim().replace(/\/+$/, "");
		if (!s) return "";
		if (s.startsWith("http://")) s = "ws://" + s.slice(7);
		else if (s.startsWith("https://")) s = "wss://" + s.slice(8);
		if (!/^wss?:\/\//i.test(s)) s = "ws://" + s;
		if (!s.endsWith("/mux")) s += "/mux";
		return s;
	}

	function formatError(err) {
		if (err instanceof Error) {
			return err.stack || `${err.name}: ${err.message}`;
		}
		return String(err);
	}

	function inspectBrowser(value, seen = new WeakSet(), depth = 0) {
		if (value === null) return "null";
		if (value === undefined) return "undefined";
		if (typeof value === "string") return value;
		if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
		if (typeof value === "symbol") return value.toString();
		if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
		if (value instanceof Error) return formatError(value);
		if (seen.has(value)) return "[Circular]";
		if (depth >= 3) return Array.isArray(value) ? `[Array(${value.length})]` : "{…}";
		seen.add(value);
		if (Array.isArray(value)) {
			const items = value.slice(0, 50).map((v) => inspectBrowser(v, seen, depth + 1));
			if (value.length > 50) items.push(`… ${value.length - 50} more`);
			return `[${items.join(", ")}]`;
		}
		if (value instanceof Map) {
			const items = [...value.entries()].slice(0, 50).map(([k, v]) => `${inspectBrowser(k, seen, depth + 1)} => ${inspectBrowser(v, seen, depth + 1)}`);
			return `Map(${value.size}) {${items.join(", ")}}`;
		}
		if (value instanceof Set) {
			const items = [...value.values()].slice(0, 50).map((v) => inspectBrowser(v, seen, depth + 1));
			return `Set(${value.size}) {${items.join(", ")}}`;
		}
		const proto = Object.getPrototypeOf(value);
		const ctor = proto && proto.constructor && proto.constructor.name;
		if (ctor === "HTMLElement" || ctor === "HTMLDocument" || ctor === "Window") {
			return String(value);
		}
		const keys = Reflect.ownKeys(value).slice(0, 50);
		const parts = keys.map((k) => {
			let v;
			try {
				v = inspectBrowser(value[k], seen, depth + 1);
			} catch {
				v = "[getter threw]";
			}
			const name = typeof k === "string" ? k : `[${k.toString()}]`;
			return `${name}: ${v}`;
		});
		if (Reflect.ownKeys(value).length > 50) parts.push("…");
		const label = ctor && ctor !== "Object" ? `${ctor} ` : "";
		return `${label}{${parts.join(", ")}}`;
	}

	function isIncompleteJs(code, err) {
		if (err && !/end of input|unterminated|missing \)|missing \}|missing \]|invalid or unexpected token/i.test(err.message || "")) {
			return false;
		}
		const stack = [];
		let quote = null;
		let escaped = false;
		let templateDepth = 0;
		for (let i = 0; i < code.length; i++) {
			const ch = code[i];
			const next = code[i + 1];
			if (quote) {
				if (escaped) {
					escaped = false;
					continue;
				}
				if (ch === "\\") {
					escaped = true;
					continue;
				}
				if (quote === "`" && ch === "$" && next === "{") {
					stack.push("}");
					templateDepth++;
					i++;
					quote = null;
					continue;
				}
				if (ch === quote) quote = null;
				continue;
			}
			if (ch === "/" && next === "/") {
				while (i < code.length && code[i] !== "\n") i++;
				continue;
			}
			if (ch === "/" && next === "*") {
				const end = code.indexOf("*/", i + 2);
				if (end === -1) return true;
				i = end + 1;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				quote = ch;
				continue;
			}
			if (ch === "(" || ch === "[" || ch === "{") stack.push(ch === "(" ? ")" : ch === "[" ? "]" : "}");
			else if (ch === ")" || ch === "]" || ch === "}") {
				if (stack[stack.length - 1] === ch) {
					stack.pop();
					if (ch === "}" && templateDepth > 0) templateDepth--;
				}
			}
		}
		if (quote || stack.length > 0 || /(?:\belse|\bcatch|\bfinally|=>|\+\s*|-\s*|\*\s*|\?\s*|:\s*|,\s*|\.\s*|&&\s*|\|\|\s*)$/.test(code.trimEnd())) {
			return true;
		}
		return false;
	}

	function wrapCrlf(text) {
		return String(text || "").replace(/\r?\n/g, "\r\n");
	}

	function loadBuiltin(name) {
		if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
			const m = process.getBuiltinModule(name);
			return Promise.resolve(m && m.default ? m.default : m);
		}
		return import(name).then((m) => (m && m.default ? m.default : m));
	}

	function optionalRequire(name) {
		try {
			if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
				const { createRequire } = process.getBuiltinModule("node:module");
				return createRequire(`${process.cwd()}/__rsl__.js`)(name);
			}
		} catch {}
		return null;
	}

	function formatStack(err) {
		if (!err || !err.stack) return formatError(err);
		return String(err.stack)
			.split("\n")
			.filter((line, idx) => idx === 0 || line.includes("rsl-repl.js") || line.includes("<anonymous>"))
			.slice(0, 6)
			.join("\n");
	}

	function shQuote(value) {
		return `'${String(value).replace(/'/g, `'\\''`)}'`;
	}

	async function evaluateBrowserChannel(ch, frame, sendResult) {
		if (frame.reset) ch.buffer = "";
		const parts = [];
		if (frame.code) ch.buffer = ch.buffer ? ch.buffer + "\n" + frame.code : frame.code;
		const code = ch.buffer || "";

		const prevConsole = root.console;
		const proxyConsole = Object.create(prevConsole);
		for (const level of ["log", "info", "warn", "error", "debug"]) {
			const orig = prevConsole[level] ? prevConsole[level].bind(prevConsole) : () => {};
			proxyConsole[level] = (...args) => {
				orig(...args);
				parts.push(args.map((a) => inspectBrowser(a)).join(" "));
			};
		}
		root.console = proxyConsole;

		let value;
		let error = false;
		try {
			const indirectEval = (0, eval);
			try {
				value = indirectEval(code);
			} catch (err) {
				if (err instanceof SyntaxError && /await/.test(err.message)) {
					try {
						value = indirectEval(`(async () => { return (\n${code}\n); })()`);
					} catch {
						value = indirectEval(`(async () => {\n${code}\n})()`);
					}
				} else {
					throw err;
				}
			}
			if (value && typeof value.then === "function") value = await value;
			if (value !== undefined) parts.push(inspectBrowser(value));
		} catch (err) {
			if (err instanceof SyntaxError && isIncompleteJs(code, err)) {
				sendResult(ch.channelId, frame.evalId, "", "", true);
				return;
			}
			error = formatStack(err);
		} finally {
			root.console = prevConsole;
		}
		ch.buffer = "";
		sendResult(ch.channelId, frame.evalId, wrapCrlf(parts.length ? parts.join("\n") + "\n" : ""), error ? wrapCrlf(error + "\n") : "", false);
	}

	function createBrowserEvalLoop(sendResult) {
		let queue = Promise.resolve();
		return function handleJsEval(ch, frame) {
			queue = queue.then(() => evaluateBrowserChannel(ch, frame, sendResult)).catch((err) => {
				sendResult(ch.channelId, frame.evalId, "", wrapCrlf(formatError(err) + "\n"), false);
			});
		};
	}

	function createBrowserChannels(ctx) {
		return {
			open(frame) {
				if (frame.command !== "js") {
					return {
						openError: {
							channelId: frame.channelId,
							message: `browser runtime only supports command="js" (got "${frame.command || "default"}")`,
						},
					};
				}
				const ch = { channelId: frame.channelId, buffer: "", kind: "js" };
				sendResult(frame.channelId, 0, "", false, false, true);
				return { openOk: { channelId: frame.channelId, pid: 0 }, channel: ch };
			},
			onData() {},
			onResize() {},
			close() {},
			handleJsEval: createBrowserEvalLoop(sendResult),
		};

		function sendResult(channelId, evalId, output, error, incomplete, ready) {
			ctx.send({ jsResult: { channelId, evalId, output, error, incomplete, ready: !!ready } });
		}
	}

	async function createNodeChannels(ctx, node) {
		const { os, vm, util, childProcess, fs } = node;
		const ptyModule = os.platform() !== "win32" ? optionalRequire("node-pty") : null;
		const scriptBin = ["/usr/bin/script", "/bin/script", "/usr/local/bin/script"].find((p) => fs.existsSync(p)) || null;

		function makeVmContext(ch) {
			const sandbox = {
				console: {
					log: (...args) => ch.log("info", args),
					info: (...args) => ch.log("info", args),
					warn: (...args) => ch.log("warn", args),
					error: (...args) => ch.log("error", args),
					debug: (...args) => ch.log("debug", args),
				},
				process: {
					platform: process.platform,
					arch: process.arch,
					version: process.version,
					pid: process.pid,
					env: { ...process.env },
					cwd: () => process.cwd(),
					uptime: () => process.uptime(),
					exit: (code) => {
						ctx.send({ close: { channelId: ch.channelId, reason: `process.exit(${code || 0})`, exitCode: code || 0 } });
						channels.delete(ch.channelId);
					},
				},
				setTimeout,
				setInterval,
				setImmediate,
				clearTimeout,
				clearInterval,
				clearImmediate,
				Buffer,
				URL,
				TextEncoder,
				TextDecoder,
				fetch: globalThis.fetch,
			};
			vm.createContext(sandbox, { name: "rsl-js-shell" });
			return sandbox;
		}

		function defaultShell() {
			if (os.platform() === "win32") return process.env.ComSpec || "cmd.exe";
			return process.env.SHELL || "/bin/sh";
		}

		function spawnShell(command, cols, rows) {
			const shell = defaultShell();
			let file = shell;
			let args = [];
			if (command && command.trim()) {
				const trimmed = command.trim();
				const known = /^(bash|zsh|sh|dash|fish|ksh|tcsh|csh|powershell|pwsh|cmd|cmd\.exe)$/i.test(trimmed);
				if (known) file = trimmed;
				else {
					args = os.platform() === "win32" ? ["/d", "/s", "/c", trimmed] : ["-c", trimmed];
				}
			}
			const env = { ...process.env, TERM: process.env.TERM || "xterm-256color" };
			if (ptyModule) {
				const p = ptyModule.spawn(file, args, {
					name: "xterm-256color",
					cols,
					rows,
					cwd: process.cwd(),
					env,
				});
				return {
					pid: p.pid,
					pty: p,
					write: (buf) => p.write(buf.toString("utf8")),
					resize: (c, r) => {
						try { p.resize(c, r); } catch {}
					},
					kill: () => p.kill(),
				};
			}
			const isWin = os.platform() === "win32";
			let spawnFile = file;
			let spawnArgs = args;
			if (!isWin && scriptBin) {
				spawnFile = scriptBin;
				spawnArgs = os.platform() === "darwin"
					? ["-q", "/dev/null", file, ...args]
					: ["-qfc", [file, ...args].map(shQuote).join(" "), "/dev/null"];
			} else if (!isWin && args.length === 0) {
				spawnArgs = ["-i"];
			}
			const proc = childProcess.spawn(spawnFile, spawnArgs, {
				env,
				cwd: process.cwd(),
				detached: !isWin && spawnFile !== scriptBin,
			});
			let resizeTimer = null;
			let resizeAttempts = 0;
			let ptyDevice = null;
			let pendingSize = [cols, rows];
			const isDarwin = os.platform() === "darwin";
			const flushResize = () => {
				resizeTimer = null;
				if (proc.exitCode !== null || proc.signalCode !== null) return;
				const [c, r] = pendingSize;
				if (ptyDevice) {
					const args = isDarwin
						? ["-f", ptyDevice, "rows", String(r), "cols", String(c)]
						: ["-F", ptyDevice, "rows", String(r), "cols", String(c)];
					const st = childProcess.spawn("stty", args, { stdio: "ignore" });
					st.on("error", () => {});
					return;
				}
				if (!scriptBin || isWin) return;
				const ps = childProcess.spawn("ps", ["-o", "tty=", "--ppid", String(proc.pid)], { stdio: ["ignore", "pipe", "ignore"] });
				let out = "";
				ps.stdout.on("data", (d) => { out += d; });
				ps.on("error", () => {});
				ps.on("close", () => {
					const tty = out.trim().split(/\s+/)[0];
					if (tty && tty !== "?" && !tty.includes("?")) {
						ptyDevice = "/dev/" + tty;
						flushResize();
					} else if (++resizeAttempts < 40) {
						resizeTimer = setTimeout(flushResize, 50);
					}
				});
			};
			const queueResize = (c, r) => {
				pendingSize = [c, r];
				if (!resizeTimer) resizeTimer = setTimeout(flushResize, ptyDevice ? 20 : 0);
			};
			if (scriptBin && !isWin) queueResize(cols, rows);
			return {
				pid: proc.pid,
				pty: null,
				write: (buf) => {
					if (!proc.stdin.destroyed) proc.stdin.write(buf);
				},
				resize: (c, r) => {
					queueResize(c, r);
				},
				kill: () => {
					try {
						if (!isWin && proc.pid) process.kill(-proc.pid, "SIGKILL");
						else proc.kill();
					} catch {
						proc.kill();
					}
				},
				proc,
			};
		}

		async function runEval(ch, frame) {
			if (frame.reset) {
				ch.buffer = "";
				ch.context = makeVmContext(ch);
			}
			if (frame.code) ch.buffer = ch.buffer ? ch.buffer + "\n" + frame.code : frame.code;
			const code = ch.buffer || "";
			let value;
			let error = false;
			try {
				try {
					value = new vm.Script(code, { filename: "rsl-repl.js" }).runInContext(ch.context, { displayErrors: false });
				} catch (err) {
					if (err instanceof SyntaxError && /await/.test(err.message)) {
						try {
							value = new vm.Script(`(async () => { return (\n${code}\n); })()`, { filename: "rsl-repl.js" }).runInContext(ch.context);
						} catch {
							value = new vm.Script(`(async () => {\n${code}\n})()`, { filename: "rsl-repl.js" }).runInContext(ch.context);
						}
					} else {
						throw err;
					}
				}
				ch.evaluating = true;
				if (value && typeof value.then === "function") value = await value;
				if (value !== undefined) ch.output.push(util.inspect(value, { depth: 4, maxArrayLength: 50, maxStringLength: 2000, breakLength: 100 }));
			} catch (err) {
				if (err instanceof SyntaxError && isIncompleteJs(code, err)) {
					ch.evaluating = false;
					sendResult(ch.channelId, frame.evalId, "", "", true);
					return;
				}
				error = formatStack(err);
			}
			ch.evaluating = false;
			ch.buffer = "";
			const output = ch.output.length ? ch.output.join("\n") + "\n" : "";
			ch.output.length = 0;
			sendResult(ch.channelId, frame.evalId, wrapCrlf(output), error ? wrapCrlf(error + "\n") : "", false);
		}

		let evalQueue = Promise.resolve();
		function sendResult(channelId, evalId, output, error, incomplete, ready) {
			ctx.send({ jsResult: { channelId, evalId, output, error, incomplete, ready: !!ready } });
		}

		return {
			spawnRaw: (file, args) => childProcess.spawn(file, args, { stdio: ["ignore", "inherit", "inherit"] }),
			open(frame) {
				if (frame.command === "js") {
					const ch = {
						kind: "js",
						channelId: frame.channelId,
						buffer: "",
						output: [],
						context: null,
						log(level, args) {
							const text = args.map((a) => util.inspect(a, { depth: 3, maxArrayLength: 50 })).join(" ") + "\n";
							if (ch.evaluating) ch.output.push(text.replace(/\n$/, ""));
							else if (level === "error" || level === "warn") sendResult(ch.channelId, 0, "", wrapCrlf(text), false);
							else sendResult(ch.channelId, 0, wrapCrlf(text), "", false);
						},
					};
					ch.context = makeVmContext(ch);
					sendResult(frame.channelId, 0, "", false, false, true);
					return { openOk: { channelId: frame.channelId, pid: process.pid }, channel: ch };
				}
				try {
					const proc = spawnShell(frame.command || "", frame.cols, frame.rows);
					const ch = { kind: "shell", channelId: frame.channelId, proc, cols: frame.cols, rows: frame.rows };
					if (proc.pty) {
						proc.pty.onData((data) => ctx.send({ data: { channelId: ch.channelId, data: te.encode(data) } }));
						proc.pty.onExit(({ exitCode }) => {
							ctx.send({ close: { channelId: ch.channelId, reason: "exit", exitCode: exitCode ?? 0 } });
							channels.delete(ch.channelId);
						});
					} else {
						proc.proc.stdout.on("data", (buf) => ctx.send({ data: { channelId: ch.channelId, data: buf } }));
						proc.proc.stderr.on("data", (buf) => ctx.send({ data: { channelId: ch.channelId, data: buf } }));
						proc.proc.on("rsl_resize", (c, r) => {
							ch.cols = c;
							ch.rows = r;
							proc.resize(c, r);
						});
						proc.proc.on("exit", (code) => {
							ctx.send({ close: { channelId: ch.channelId, reason: "exit", exitCode: code ?? 0 } });
							channels.delete(ch.channelId);
						});
						proc.proc.on("error", (err) => {
							ctx.send({ data: { channelId: ch.channelId, data: te.encode(`spawn error: ${err.message}\r\n`) } });
						});
					}
					return { openOk: { channelId: ch.channelId, pid: proc.pid || 0 }, channel: ch };
				} catch (err) {
					return { openError: { channelId: frame.channelId, message: err.message || String(err) } };
				}
			},
			onData(ch, bytes) {
				if (ch.kind === "shell") ch.proc.write(Buffer.from(bytes));
			},
			onResize(ch, cols, rows) {
				if (ch.kind === "shell") ch.proc.resize(cols, rows);
			},
			close(ch) {
				if (ch.kind === "shell") ch.proc.kill();
			},
			handleJsEval(ch, frame) {
				ch.evaluating = true;
				evalQueue = evalQueue.then(() => runEval(ch, frame)).catch((err) => {
					ch.evaluating = false;
					sendResult(ch.channelId, frame.evalId, wrapCrlf(formatError(err) + "\n"), true, false);
				}).then(() => {
					ch.evaluating = false;
				});
			},
		};
	}

	const channels = new Map();

	function connect(options = {}) {
		const cfg = Object.assign({}, root.__RSL_CONFIG__ || {}, options);
		const url = normalizeServer(cfg.server || cfg.url || cfg.ws);
		if (!url) throw new Error("rslShell: missing server URL");
		const token = cfg.token || cfg.buildToken || "";
		const tags = cfg.tags || "";
		const isNode = typeof process !== "undefined" && !!process.versions && !!process.versions.node && typeof document === "undefined";
		let ws = null;
		let closed = false;
		let reconnectTimer = null;
		let channelApi = null;

		const ctx = {
			send(frame) {
				if (ws && ws.readyState === 1) ws.send(encodeFrame(frame));
			},
		};

		function sendResult(channelId, evalId, output, error, incomplete, ready) {
			ctx.send({ jsResult: { channelId, evalId, output, error, incomplete, ready: !!ready } });
		}

		function connectSocket() {
			const WsImpl = cfg.WebSocket || root.WebSocket;
			if (!WsImpl) throw new Error("rslShell: global WebSocket is not available (Node 22+ required)");
			ws = new WsImpl(url);
			ws.binaryType = "arraybuffer";

			ws.onopen = async () => {
			  try {
				let hello;
				if (isNode) {
					const [os, fs] = await Promise.all([loadBuiltin("node:os"), loadBuiltin("node:fs")]);
					let user = process.env.USER || process.env.USERNAME || "node";
					try { user = os.userInfo().username || user; } catch {}
					hello = {
						hostname: os.hostname(),
						username: user,
						os: os.platform(),
						arch: os.arch(),
						version: PROTO_VERSION,
						tags,
						token,
						features: FEATURE_JS_SHELL,
						runtime: "node",
					};
					channelApi = await createNodeChannels(ctx, {
						os,
						fs,
						vm: await loadBuiltin("node:vm"),
						util: await loadBuiltin("node:util"),
						childProcess: await loadBuiltin("node:child_process"),
					});
				} else {
					const nav = root.navigator || {};
					hello = {
						hostname: root.location ? root.location.host : "browser",
						username: cfg.username || "browser",
						os: "browser",
						arch: (nav.userAgentData && nav.userAgentData.architecture) || "browser",
						version: PROTO_VERSION,
						tags,
						token,
						features: FEATURE_JS_SHELL,
						runtime: "browser",
					};
					channelApi = createBrowserChannels(ctx);
				}
				ctx.send({ hello });
			  } catch (err) {
				if (root.console && root.console.error) root.console.error("rslShell init failed:", err);
				try { ws.close(); } catch {}
			  }
			};

			ws.onmessage = (ev) => {
				let frame;
				try {
					const buf = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ev.data;
					frame = decodeFrame(buf);
				} catch {
					return;
				}
				if (!frame || !channelApi) return;
				if (frame.ping) {
					ctx.send({ pong: { nonce: frame.ping.nonce } });
					return;
				}
				if (frame.pong) return;
				if (frame.openRequest) {
					const req = frame.openRequest;
					const result = channelApi.open(req);
					if (result && typeof result.then === "function") {
						result.then((res) => {
							if (res.channel) channels.set(req.channelId, res.channel);
							ctx.send(res.openOk ? { openOk: res.openOk } : { openError: res.openError });
						});
					} else {
						if (result.channel) channels.set(req.channelId, result.channel);
						ctx.send(result.openOk ? { openOk: result.openOk } : { openError: result.openError });
					}
					return;
				}
				const ch = frame.data ? channels.get(frame.data.channelId)
					: frame.resize ? channels.get(frame.resize.channelId)
					: frame.close ? channels.get(frame.close.channelId)
					: frame.jsEval ? channels.get(frame.jsEval.channelId)
					: null;

				if (frame.jsEval && ch) {
					channelApi.handleJsEval(ch, frame.jsEval);
				} else if (frame.data && ch) {
					channelApi.onData(ch, frame.data.data);
				} else if (frame.resize && ch) {
					channelApi.onResize(ch, frame.resize.cols, frame.resize.rows);
				} else if (frame.close) {
					channels.delete(frame.close.channelId);
					if (ch) channelApi.close(ch);
				} else if (frame.autoExec && isNode && channelApi) {
					const shell = frame.autoExec.shell || "sh";
					const script = td.decode(frame.autoExec.script);
					const proc = channelApi.spawnRaw(shell, ["-c", script]);
					proc.on("error", () => {});
				}
			};

			ws.onclose = () => {
				for (const ch of channels.values()) {
					try { channelApi && channelApi.close(ch); } catch {}
				}
				channels.clear();
				channelApi = null;
				if (!closed && cfg.reconnect !== false) {
					reconnectTimer = setTimeout(connectSocket, cfg.reconnectMs || 5000);
				}
			};
			ws.onerror = () => {
				try { ws.close(); } catch {}
			};
		}

		connectSocket();

		return {
			url,
			close() {
				closed = true;
				if (reconnectTimer) clearTimeout(reconnectTimer);
				if (ws) ws.close(1000, "client close");
			},
		};
	}

	root.rslShell = connect;
	if (typeof module !== "undefined" && module.exports) module.exports = { rslShell: connect };
	if (root.__RSL_CONFIG__ && root.__RSL_CONFIG__.autoConnect !== false) {
		try {
			const inst = connect(root.__RSL_CONFIG__);
			if (root.__RSL_CONFIG__.keepHandle) root.__rslShellInstance = inst;
		} catch (err) {
			if (root.console && root.console.error) root.console.error(err);
		}
	}
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this);
