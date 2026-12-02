'use strict';

// Stores one csTimer export bundle (all sessions + properties) in a private blob.
//
// GET  /api/data[?etag=E]  200 + raw bytes (gzip or JSON), 204 if the blob's etag is still E, 404 if nothing is stored
// POST /api/data           body = raw bytes; x-cstimer-base-etag: E  -> write only if the blob is still E
//                                             (no base etag)          -> write only if no blob exists yet
//                                             x-cstimer-force: 1      -> back up the current blob, then overwrite it
//                          200 on success, 412 when the condition fails
// Every response carries the blob's current etag in x-cstimer-etag.

const zlib = require('zlib');
const { BlobServiceClient } = require('@azure/storage-blob');

const DATA_BLOB = 'cstimer.json';
const BACKUP_PREFIX = 'conflicts/';
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_JSON_BYTES = 500 * 1024 * 1024;

const ETAG_HEADER = 'x-cstimer-etag';
const BASE_ETAG_HEADER = 'x-cstimer-base-etag';
const FORCE_HEADER = 'x-cstimer-force';

function isGzip(buf) {
	return buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function json(status, body, headers) {
	return {
		status: status,
		jsonBody: body,
		headers: Object.assign({ 'Cache-Control': 'no-store' }, headers)
	};
}

function readPrincipal(request) {
	const header = request.headers.get('x-ms-client-principal');
	if (!header) {
		return null;
	}
	try {
		return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
	} catch (err) {
		return null;
	}
}

// Static Web Apps only guarantees the caller is signed in; this limits the API to the listed userIds.
// userId is the Static Web Apps-specific id shown at /.auth/me, not the Entra object id.
function checkAccess(request) {
	const principal = readPrincipal(request);
	const userId = principal && principal.userId;
	if (!userId) {
		return json(401, { error: 'Not signed in' });
	}
	const allowed = (process.env.ALLOWED_USER_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
	if (allowed.length === 0) {
		return json(500, { error: 'ALLOWED_USER_ID is not configured', userId: userId });
	}
	if (allowed.indexOf(userId) === -1) {
		return json(403, { error: 'This account is not allowed to sync', userId: userId });
	}
	return null;
}

async function streamToBuffer(stream) {
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

// Returns { body, etag } for the stored blob, or null if there is none.
async function readBlob(blob) {
	try {
		const download = await blob.download();
		return { body: await streamToBuffer(download.readableStreamBody), etag: download.etag };
	} catch (err) {
		if (err.statusCode === 404) {
			return null;
		}
		throw err;
	}
}

function writeBlob(blob, body, conditions, metadata) {
	return blob.upload(body, body.length, {
		conditions: conditions,
		metadata: metadata,
		blobHTTPHeaders: {
			blobContentType: 'application/json',
			// With Content-Encoding set, downloading the blob from the portal yields a plain csTimer export file.
			blobContentEncoding: isGzip(body) ? 'gzip' : undefined
		}
	});
}

function isConditionFailure(err) {
	// 412 ConditionNotMet (If-Match), 409 BlobAlreadyExists (If-None-Match: *)
	return err.statusCode === 412 || err.statusCode === 409;
}

async function currentEtag(blob) {
	try {
		return (await blob.getProperties()).etag;
	} catch (err) {
		return null;
	}
}

async function getData(request, container) {
	const blob = container.getBlockBlobClient(DATA_BLOB);
	const knownEtag = request.query.get('etag');
	if (knownEtag) {
		const etag = await currentEtag(blob);
		if (etag === knownEtag) {
			return { status: 204, headers: { 'Cache-Control': 'no-store', [ETAG_HEADER]: etag } };
		}
	}
	const stored = await readBlob(blob);
	if (!stored) {
		return json(404, { error: 'No synced data yet' });
	}
	return {
		status: 200,
		body: stored.body,
		headers: {
			'Cache-Control': 'no-store',
			'Content-Type': 'application/octet-stream',
			[ETAG_HEADER]: stored.etag
		}
	};
}

// Parses the upload so a broken client can't replace good data with garbage. Returns the solve count.
function validateBundle(body) {
	const text = (isGzip(body) ? zlib.gunzipSync(body, { maxOutputLength: MAX_JSON_BYTES }) : body).toString('utf8');
	const data = JSON.parse(text);
	if (!data || typeof data !== 'object' || Array.isArray(data)) {
		throw new Error('not an object');
	}
	let solves = 0;
	for (const key of Object.keys(data)) {
		if (/^session\d+$/.test(key) && Array.isArray(data[key])) {
			solves += data[key].length;
		}
	}
	return solves;
}

// Overwrites the blob, first copying whatever it replaces to conflicts/<time>.json.
// The overwrite is conditional on the copied etag, so a write that lands in between is never lost unbacked.
async function forceWrite(container, blob, body, metadata, context) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const previous = await readBlob(blob);
		if (previous) {
			const backupName = BACKUP_PREFIX + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
			await writeBlob(container.getBlockBlobClient(backupName), previous.body, undefined, undefined);
			context.log('Backed up ' + DATA_BLOB + ' (' + previous.etag + ') to ' + backupName);
		}
		try {
			return await writeBlob(blob, body, previous ? { ifMatch: previous.etag } : { ifNoneMatch: '*' }, metadata);
		} catch (err) {
			if (!isConditionFailure(err)) {
				throw err;
			}
		}
	}
	return null;
}

async function putData(request, container, context) {
	const body = Buffer.from(await request.arrayBuffer());
	if (body.length === 0) {
		return json(400, { error: 'Empty body' });
	}
	if (body.length > MAX_BODY_BYTES) {
		return json(413, { error: 'Body larger than ' + MAX_BODY_BYTES + ' bytes' });
	}
	let solves;
	try {
		solves = validateBundle(body);
	} catch (err) {
		return json(400, { error: 'Body is not a csTimer export: ' + err.message });
	}
	const metadata = { solves: String(solves) };
	const blob = container.getBlockBlobClient(DATA_BLOB);

	let result = null;
	if (request.headers.get(FORCE_HEADER) === '1') {
		result = await forceWrite(container, blob, body, metadata, context);
	} else {
		const baseEtag = request.headers.get(BASE_ETAG_HEADER);
		try {
			result = await writeBlob(blob, body, baseEtag ? { ifMatch: baseEtag } : { ifNoneMatch: '*' }, metadata);
		} catch (err) {
			if (!isConditionFailure(err)) {
				throw err;
			}
		}
	}

	if (!result) {
		const etag = await currentEtag(blob);
		return json(412, { error: 'Cloud data changed since this device last synced', etag: etag },
			etag ? { [ETAG_HEADER]: etag } : {});
	}
	return json(200, { etag: result.etag, solves: solves }, { [ETAG_HEADER]: result.etag });
}

function defaultContainer() {
	let pending = null;
	return function() {
		if (!pending) {
			const connection = process.env.STORAGE_CONNECTION_STRING;
			if (!connection) {
				return Promise.reject(new Error('STORAGE_CONNECTION_STRING is not configured'));
			}
			const container = BlobServiceClient.fromConnectionString(connection)
				.getContainerClient(process.env.STORAGE_CONTAINER || 'userdata');
			pending = container.createIfNotExists().then(() => container, (err) => {
				pending = null;
				throw err;
			});
		}
		return pending;
	};
}

function createHandler(getContainer) {
	return async function(request, context) {
		const denied = checkAccess(request);
		if (denied) {
			return denied;
		}
		try {
			const container = await getContainer();
			if (request.method === 'GET') {
				return await getData(request, container);
			}
			if (request.method === 'POST') {
				return await putData(request, container, context);
			}
			return json(405, { error: 'Method not allowed' });
		} catch (err) {
			context.error(err);
			return json(500, { error: err.message });
		}
	};
}

module.exports = {
	createHandler: createHandler,
	handleData: createHandler(defaultContainer())
};
