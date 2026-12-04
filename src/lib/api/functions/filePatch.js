const _mp3UrlMap = new Map();
const _codecMap = new Map();
const _customTrackMap = new Map();
const _customTrackMetaMap = new Map();

const _fileInfoPatchedPrototypes = new WeakSet();
const _fileInfoWrappedFactories = new WeakSet();
const _fileInfoPatchedMethods = new WeakSet();
let _fileInfoChunkHooked = false;

function patchFileInfo() {
	const appRequire = getAppRequire();
	if (!appRequire?.m) return;
	const originalFactory = Symbol.for("fckcensor.webpack.originalFactory");

	function sourceOf(factory) {
		const seen = new Set();
		while (typeof factory === "function" && !seen.has(factory)) {
			seen.add(factory);
			const original = factory[originalFactory];
			if (typeof original !== "function") break;
			factory = original;
		}
		return typeof factory === "function" ? String(factory) : "";
	}

	function normalizeIds(value) {
		if (Array.isArray(value)) return value;
		if (typeof value === "string") {
			return value
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean);
		}
		return typeof value === "number" ? [value] : [];
	}

	function representIds(ids, original) {
		if (typeof original === "string") return ids.join(",");
		if (typeof original === "number") return Number(ids[0]);
		return [...ids];
	}

	function remember(info, fallback) {
		const id = info?.trackId ?? fallback;
		const url = info?.url || info?.urls?.[0];
		if (url && id != null) {
			_mp3UrlMap.set(String(id), url);
			_codecMap.set(String(id), info.codec ?? "mp3");
		}
	}

	function customInfo(id) {
		const custom = _customTrackMap.get(String(id));
		return {
			trackId: String(id),
			url: custom.url,
			urls: [custom.url],
			key: custom.key ?? "",
			codec: custom.codec ?? "mp3",
			bitrate: custom.bitrate ?? 320,
			gain: false,
			preview: false,
			transport: "raw",
		};
	}

	function patchExports(exports, factorySource) {
		const visited = new WeakSet();
		function visit(value) {
			if (!value || !["object", "function"].includes(typeof value)) return;
			if (visited.has(value)) return;
			visited.add(value);
			const proto = typeof value === "function" ? value.prototype : null;
			if (
				proto &&
				!_fileInfoPatchedPrototypes.has(proto) &&
				!_fileInfoPatchedMethods.has(proto.getFileInfo) &&
				typeof proto.getFileInfo === "function" &&
				typeof proto.getFileInfoBatch === "function"
			) {
				const single = proto.getFileInfo;
				const batch = proto.getFileInfoBatch;
				const modern = /resources\/v2\/file-info|\bfileInfos?\b/.test(
					sourceOf(single) + sourceOf(batch) + factorySource,
				);
				const singleKey = modern ? "fileInfo" : "downloadInfo";
				const batchKey = modern ? "fileInfos" : "downloadInfos";
				proto.getFileInfo = async function (...args) {
					const arg = args[0];
					const id = arg?.trackId ?? arg?.id ?? arg;
					if (_customTrackMap.has(String(id))) {
						const info = customInfo(id);
						remember(info, id);
						return { trackId: String(id), [singleKey]: info };
					}
					const result = await single.apply(this, args);
					remember(
						result?.fileInfo ?? result?.downloadInfo,
						result?.trackId ?? id,
					);
					return result;
				};
				proto.getFileInfoBatch = async function (...args) {
					const params = args[0];
					const rawIds =
						params && typeof params === "object" && !Array.isArray(params)
							? params.trackIds
							: params;
					const ids = normalizeIds(rawIds);
					const customIds = ids.filter((id) => _customTrackMap.has(String(id)));
					const requested = customIds.length
						? ids.filter((id) => !_customTrackMap.has(String(id)))
						: ids;
					let result;
					if (customIds.length) {
						if (requested.length) {
							const trackIds = representIds(requested, rawIds);
							const forwarded =
								params && typeof params === "object" && !Array.isArray(params)
									? { ...params, trackIds }
									: trackIds;
							result = await batch.call(this, forwarded, ...args.slice(1));
						} else {
							result = { [batchKey]: [] };
						}
					} else {
						result = await batch.apply(this, args);
					}
					const key =
						result?.fileInfos != null
							? "fileInfos"
							: result?.downloadInfos != null
								? "downloadInfos"
								: batchKey;
					const infos = result?.[key] ?? [];
					infos.forEach((info, index) => remember(info, requested[index]));
					if (!customIds.length) return result;
					const byId = new Map();
					infos.forEach((info, index) => {
						const id = info?.trackId ?? requested[index];
						const entries = byId.get(String(id)) ?? [];
						entries.push(
							info?.trackId == null ? { ...info, trackId: id } : info,
						);
						byId.set(String(id), entries);
					});
					const combined = [];
					for (const id of ids) {
						if (_customTrackMap.has(String(id))) {
							const info = customInfo(id);
							remember(info, id);
							combined.push(info);
						} else {
							const info = byId.get(String(id))?.shift();
							if (info != null) combined.push(info);
						}
					}
					const merged = { ...result, [key]: combined };
					if (Object.hasOwn(result, "trackIds")) {
						merged.trackIds = representIds(ids, result.trackIds);
					}
					return merged;
				};
				_fileInfoPatchedMethods.add(proto.getFileInfo);
				_fileInfoPatchedPrototypes.add(proto);
			}
			for (const key of Object.keys(value)) {
				try {
					visit(value[key]);
				} catch {}
			}
		}
		visit(exports);
	}

	function wrapFactories(modules) {
		for (const id of Object.keys(modules)) {
			const factory = modules[id];
			if (
				typeof factory !== "function" ||
				_fileInfoWrappedFactories.has(factory)
			)
				continue;
			const source = sourceOf(factory);
			if (!source.includes("getFileInfo")) continue;
			const wrapped = function (...args) {
				const result = factory.apply(this, args);
				patchExports(args[0]?.exports ?? args[1], source);
				return result;
			};
			wrapped[originalFactory] = factory;
			_fileInfoWrappedFactories.add(wrapped);
			modules[id] = wrapped;
		}
	}

	wrapFactories(appRequire.m);
	for (const id of Object.keys(appRequire.m)) {
		try {
			const source = sourceOf(appRequire.m[id]);
			if (!source.includes("getFileInfo")) continue;
			patchExports(appRequire(id), source);
		} catch {}
	}
	const chunks = window.webpackChunk_N_E;
	if (chunks?.push && !_fileInfoChunkHooked) {
		const push = chunks.push;
		chunks.push = function (...entries) {
			for (const entry of entries) {
				if (entry?.[1]) wrapFactories(entry[1]);
			}
			return push.apply(this, entries);
		};
		_fileInfoChunkHooked = true;
	}
}

patchFileInfo();
