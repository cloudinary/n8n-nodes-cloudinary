import { IDataObject, ApplicationError } from 'n8n-workflow';
import { sha256 } from './sha256.utils';
import { CloudinaryCredentials } from './operations/types';
import { version } from '../../package.json';

const CLOUDINARY_API_BASE = 'https://api.cloudinary.com/v1_1';

/** User-Agent sent on every Cloudinary request. */
export const USER_AGENT = `n8n-nodes-cloudinary/${version}`;

/** Standard JSON headers (Content-Type + User-Agent) shared across handlers. */
export const jsonHeaders = (): Record<string, string> => ({
	'Content-Type': 'application/json',
	'User-Agent': USER_AGENT,
});

/** HTTP Basic auth pair for the Admin API (api_key:api_secret). */
export const basicAuth = (creds: CloudinaryCredentials): { username: string; password: string } => ({
	username: creds.apiKey,
	password: creds.apiSecret,
});

/**
 * Build the signed-upload endpoint URL for a given cloud and resource type.
 */
export const buildUploadUrl = (cloudName: string, resourceType: string): string =>
	`${CLOUDINARY_API_BASE}/${cloudName}/${resourceType}/upload`;

/**
 * Build the Admin API resource-update URL (used by tag/metadata updates).
 */
export const buildResourceUpdateUrl = (
	cloudName: string,
	resourceType: string,
	type: string,
	publicId: string,
): string => `${CLOUDINARY_API_BASE}/${cloudName}/resources/${resourceType}/${type}/${publicId}`;

/**
 * Build the Admin API resource URL keyed by the immutable asset_id. Used by the
 * asset_id-based endpoints (`GET`/`PUT /resources/:asset_id`).
 */
export const buildResourceByAssetIdUrl = (cloudName: string, assetId: string): string =>
	`${CLOUDINARY_API_BASE}/${cloudName}/resources/${assetId}`;

/** The default shared delivery host. Accounts on a private CDN or a custom
 * hostname (CNAME) deliver from elsewhere — see `buildDeliveryUrl`. */
const SHARED_DELIVERY_HOST = 'res.cloudinary.com';

export interface DeliveryUrlOptions {
	cloudName: string;
	/** image | video | raw */
	resourceType: string;
	/** upload | private | authenticated | fetch | ... */
	type: string;
	publicId: string;
	/** Already-joined transformation string (see `joinTransformation`). May be empty. */
	transformation?: string;
	/** Target extension without the leading dot (e.g. `jpg`). */
	format?: string;
	/** Asset version; emitted as a `v<version>` path segment when present. */
	version?: string | number;
	/** Account is on a private CDN: host becomes `<cloud>-res.cloudinary.com`. */
	privateCdn?: boolean;
	/** Custom delivery hostname (CNAME / secure_distribution). Overrides the host. */
	secureDistribution?: string;
	/** Append the `?_a=` analytics signature. Off by default so the bare builder stays
	 * pure; the Transform flow enables it from the credential toggle. */
	analytics?: boolean;
}

/**
 * Normalize a user-supplied custom delivery hostname (CNAME / secure_distribution):
 * strip any scheme and trailing slashes so we always control the `https://` prefix.
 */
const normalizeDeliveryHost = (host: string): string =>
	host
		.trim()
		.replace(/^https?:\/\//i, '')
		.replace(/\/+$/, '');

/**
 * Percent-encode a `fetch` remote source URL for use as a delivery path segment,
 * mirroring the Cloudinary SDKs' "smart escape": path-safe characters
 * (`A-Za-z0-9_.-/:`) stay readable while everything else — notably `?`, `#`, `&`,
 * `=`, and spaces — is percent-encoded (as UTF-8, via `encodeURIComponent` on each
 * unsafe run). Without this, a source like `https://host/a.jpg?sig=x#v1` would be
 * split by the browser at `?`/`#`, so Cloudinary would receive only the truncated
 * path and never the full remote URL. Applied to `fetch` only — the social-source
 * types take opaque IDs, not URLs, so their identifiers pass through untouched.
 */
const smartEscapeFetchUrl = (source: string): string =>
	source.replace(/[^A-Za-z0-9_.\-/:]+/g, (run) => encodeURIComponent(run));

// Delivery-URL analytics: the obfuscated `?_a=` param the SDKs append so Cloudinary
// can measure which integration built a URL. CDN-stripped, zero delivery impact. We
// emit "Algorithm B": algoVersion(B) product(B) code sdkVer(3) techVer(2) feature.
// Spec: Confluence "SDK SPEC - URL analytics"; integration code from its Appendix C.

/** *Standard* base64 (`+`/`/` at 62/63), NOT URL-safe — must byte-match the SDKs' table
 * and the log parser (`SdkTokenDecoder.B64CHARS` in CloudinaryLtd/analytics). */
const ANALYTICS_BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const ANALYTICS_ALGO_VERSION = 'B';
/** Product char: `A` = Classic SDKs, `B` = Integrations (signals an Appendix C code). */
const ANALYTICS_PRODUCT_INTEGRATIONS = 'B';
/** n8n's integration code in the spec's Appendix C. */
const ANALYTICS_INTEGRATION_CODE = 'I';
/** No per-URL feature is tracked; the spec's default feature char is `0`. */
const ANALYTICS_NO_FEATURE = '0';

/**
 * Pack a dotted version into the spec's base64. `parts` = leading components kept
 * (3 → SDK semver, 2 → platform major.minor): each padded to 2 digits, reversed
 * (patch→major), packed into `parts*6` bits, split into 6-bit symbols. Throws on a
 * >2-digit part or a packed value wider than `parts*6` bits, e.g. patch ≥ 27 (caller
 * maps to the `E` sentinel). E.g. `1.24.0`→`Alh`, `12`→`AM`.
 */
const encodeAnalyticsVersion = (version: string, parts: number): string => {
	const components = version.split('.').slice(0, parts);
	while (components.length < parts) components.push('0');
	const padded = components.map((c) => {
		if (!/^\d{1,2}$/.test(c)) throw new Error(`Unencodable version component: "${c}"`);
		return c.padStart(2, '0');
	});
	const packed = Number(padded.reverse().join(''));
	const binary = packed.toString(2).padStart(parts * 6, '0');
	if (binary.length > parts * 6) throw new Error(`Version too large to encode: "${version}"`);
	const symbols = binary.match(/.{6}/g) ?? [];
	return symbols.map((sixBits) => ANALYTICS_BASE64[parseInt(sixBits, 2)]).join('');
};

export interface AnalyticsSignatureOptions {
	/** This package's version (the "SDK version"). */
	sdkVersion: string;
	/** The host platform version (`process.versions.node`). */
	techVersion: string;
	/** Override the integration code (defaults to n8n's Appendix C code). */
	integrationCode?: string;
	/** Override the feature char (defaults to none). */
	feature?: string;
}

/**
 * Build the `_a` signature (Algorithm B). Returns the spec's `E` sentinel if a version
 * can't be encoded, so a bad version degrades rather than breaks the URL.
 */
export const buildAnalyticsSignature = (opts: AnalyticsSignatureOptions): string => {
	try {
		return (
			ANALYTICS_ALGO_VERSION +
			ANALYTICS_PRODUCT_INTEGRATIONS +
			(opts.integrationCode ?? ANALYTICS_INTEGRATION_CODE) +
			encodeAnalyticsVersion(opts.sdkVersion, 3) +
			encodeAnalyticsVersion(opts.techVersion, 2) +
			(opts.feature ?? ANALYTICS_NO_FEATURE)
		);
	} catch {
		return 'E';
	}
};

/** This node's signature, computed once from the package + Node.js versions. */
const DELIVERY_ANALYTICS_SIGNATURE = buildAnalyticsSignature({
	sdkVersion: version,
	techVersion: process.versions.node,
});

/**
 * Build a Cloudinary delivery URL — the "third flow" that makes no API call. The
 * host and cloud-name placement vary by account (see CLAUDE.md / Cloudinary's
 * `advanced_url_delivery_options`):
 *   - default (shared):  `https://res.cloudinary.com/<cloud>/<rt>/<type>/...`  (cloud in path)
 *   - private CDN:        `https://<cloud>-res.cloudinary.com/<rt>/<type>/...`  (cloud in subdomain)
 *   - custom hostname:    `https://<host>/<rt>/<type>/...`                      (cloud absent)
 * The cloud name is emitted in the path only on the shared host; a private CDN or
 * CNAME drops it. Mirrors how the official SDKs resolve `private_cdn` /
 * `secure_distribution` from explicit config rather than detection.
 */
export const buildDeliveryUrl = (opts: DeliveryUrlOptions): string => {
	const {
		cloudName,
		resourceType,
		type,
		publicId,
		transformation,
		format,
		version,
		privateCdn,
		secureDistribution,
	} = opts;

	const cname = secureDistribution ? normalizeDeliveryHost(secureDistribution) : '';
	const host = cname || (privateCdn ? `${cloudName}-${SHARED_DELIVERY_HOST}` : SHARED_DELIVERY_HOST);
	const includeCloudName = !privateCdn && !cname;

	// A `fetch` public_id is a full remote URL; escape it so query/fragment chars
	// don't break the Cloudinary request path. Stored/social ids pass through.
	const id = type === 'fetch' ? smartEscapeFetchUrl(publicId) : publicId;
	const idWithFormat = format ? `${id}.${format}` : id;
	const versionSegment =
		version !== undefined && version !== '' ? `v${version}` : undefined;

	const segments = [
		includeCloudName ? cloudName : undefined,
		resourceType,
		type,
		transformation,
		versionSegment,
		idWithFormat,
	].filter((s): s is string => s !== undefined && s !== '');

	const url = `https://${host}/${segments.join('/')}`;

	// Skip when the public_id contains `?` (fetch/upload-mapping sources): it collides
	// with the `?_a=` separator and breaks some origins, matching the SDKs (spec
	// "Limitations"). Checks the raw public_id, before fetch smart-escaping.
	if (opts.analytics && !publicId.includes('?')) {
		return `${url}?_a=${DELIVERY_ANALYTICS_SIGNATURE}`;
	}
	return url;
};

/**
 * Join transformation components into the slash-separated chain Cloudinary expects.
 * Commas separate qualifiers *within* a component (the caller's responsibility);
 * this joins components with `/` and drops empty/whitespace-only entries so callers
 * can pass conditional pieces (e.g. an optional optimize tail) without guarding.
 */
export const joinTransformation = (components: Array<string | undefined | null>): string =>
	components
		.map((c) => (c == null ? '' : c.trim()))
		.filter((c) => c.length > 0)
		.join('/');

/**
 * Build the Upload API tag-action URL: `POST /:resource_type/tags`. The mutation
 * itself is selected by the `command` body field (add | remove | remove_all | replace).
 * Signed auth (api_key + timestamp + signature) — not Basic.
 */
export const buildTagsActionUrl = (cloudName: string, resourceType: string): string =>
	`${CLOUDINARY_API_BASE}/${cloudName}/${resourceType}/tags`;

/**
 * Build the Admin API bulk-delete URL: `DELETE /resources/:resource_type/:type`.
 * Cloudinary's delete endpoint is always per-(resource_type, type) — there is no
 * asset_id-keyed delete shape, and the public_ids are passed in the query string.
 */
export const buildResourceDeleteUrl = (
	cloudName: string,
	resourceType: string,
	type: string,
): string => `${CLOUDINARY_API_BASE}/${cloudName}/resources/${resourceType}/${type}`;

/**
 * Split a comma-separated string of identifiers into a trimmed, empty-filtered
 * array. Used by bulk endpoints that accept "id1, id2, id3" from the user.
 */
export const splitCsvIds = (csv: string): string[] =>
	csv
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

// Cloudinary's structured-metadata format documents `=`, `"`, and `|` as the
// characters that must be backslash-escaped when they appear inside a value
// (https://cloudinary.com/documentation/image_upload_api_reference#metadata).
// Comma is NOT escaped — inside a list it's the element separator.
const escapeMetadataValue = (value: string): string => value.replace(/([=|"])/g, '\\$1');

/**
 * Convert a structured-metadata object (or JSON string) into the pipe-separated
 * `key=value|key=value` string Cloudinary expects. Array values become a
 * bracketed, comma-separated list of quoted strings (e.g. `color=["green","red"]`),
 * matching Cloudinary's multi-value field format. Delimiter characters (`=`, `"`,
 * `|`) are backslash-escaped inside every value — scalar and list element alike —
 * so a value containing them can't be misparsed as another field, pair, or list
 * boundary. Throws ApplicationError on invalid JSON input.
 */
export const metadataToPipeString = (input: IDataObject | string): string => {
	let metadata: IDataObject;
	try {
		metadata = typeof input === 'object' ? input : (JSON.parse(input) as IDataObject);
	} catch (error) {
		throw new ApplicationError('Invalid JSON for structured metadata');
	}
	return Object.keys(metadata)
		.map((key) => {
			const value = metadata[key];
			if (value === undefined || value === null) {
				return undefined;
			}
			if (Array.isArray(value)) {
				const items = value
					.map((item) => `"${escapeMetadataValue(String(item))}"`)
					.join(',');
				return `${key}=[${items}]`;
			}
			return `${key}=${escapeMetadataValue(String(value))}`;
		})
		.filter((pair): pair is string => pair !== undefined)
		.join('|');
};

/**
 * Generate Cloudinary signature for signed uploads
 */
export const generateCloudinarySignature = (params: IDataObject, apiSecret: string): string => {
	// Remove params that are never part of the string to sign (file, cloud_name,
	// resource_type, and api_key — plus any pre-existing signature).
	const { signature, api_key, file, resource_type, cloud_name, ...paramsToSign } = params;

	// Sort parameters alphabetically and create the query string. Cloudinary omits
	// parameters with empty values from the string to sign it computes server-side,
	// so we must drop them too — otherwise a blank field (e.g. an empty `metadata`)
	// gets included here but not there, and the signatures will not match.
	const sortedParams = Object.keys(paramsToSign)
		.filter((key) => {
			const value = paramsToSign[key];
			return value !== undefined && value !== null && value !== '';
		})
		.sort()
		.map((key) => `${key}=${paramsToSign[key]}`)
		.join('&');

	// Append API secret
	const stringToSign = `${sortedParams}${apiSecret}`;

	// Generate the digest using the pure-JS SHA-256 implementation
	return sha256(stringToSign);
}

/**
 * Create multipart form data without external dependencies
 */
export const createMultipartBody = (fields: Record<string, string>, fileData: Buffer, fileName: string, mimeType: string): { body: Buffer; boundary: string } => {
	const boundary = `----formdata-n8n-${Math.random().toString(16).slice(2)}`;
	const CRLF = '\r\n';
	
	let body = '';
	
	// Add text fields
	for (const [name, value] of Object.entries(fields)) {
		body += `--${boundary}${CRLF}`;
		body += `Content-Disposition: form-data; name="${name}"${CRLF}`;
		body += CRLF;
		body += value;
		body += CRLF;
	}
	
	// Add file field. Sanitize the filename: strip CR/LF (which would inject extra
	// multipart headers) and replace embedded double-quotes (which would close the
	// quoted filename attribute early) so a hostile or odd filename can't break framing.
	const safeFileName = fileName.replace(/[\r\n]/g, '').replace(/"/g, "'");
	body += `--${boundary}${CRLF}`;
	body += `Content-Disposition: form-data; name="file"; filename="${safeFileName}"${CRLF}`;
	body += `Content-Type: ${mimeType}${CRLF}`;
	body += CRLF;
	
	// Convert string part to buffer and concatenate with file data
	const textBuffer = Buffer.from(body, 'utf8');
	const endBuffer = Buffer.from(`${CRLF}--${boundary}--${CRLF}`, 'utf8');
	
	const finalBody = Buffer.concat([textBuffer, fileData, endBuffer]);
	
	return { body: finalBody, boundary };
}

/**
 * Build a Cloudinary search expression, auto-injecting a `resource_type:` clause
 * based on the user's selected resource types. The clause is skipped if the
 * input expression already contains a `resource_type:` (or `resource_type=`)
 * clause, or if all three resource types are selected (no filter needed).
 */
export const buildSearchExpression = (input: string, resourceTypes: string[]): string => {
	const hasResourceTypeClause = /\bresource_type\s*[:=]/i.test(input);
	if (hasResourceTypeClause || resourceTypes.length === 0 || resourceTypes.length >= 3) {
		return input;
	}
	const clause =
		resourceTypes.length === 1
			? `resource_type:${resourceTypes[0]}`
			: `resource_type:(${resourceTypes.join(' OR ')})`;
	return input ? `(${input}) AND ${clause}` : clause;
};

export interface CloudinaryErrorInfo {
	status: number | string | undefined;
	retryAfter: string | undefined;
	cloudinaryMessage: string | undefined;
}

/**
 * Extract status, Retry-After, and Cloudinary's error message from an n8n
 * httpRequestWithAuthentication error. Only handles shapes that n8n / the
 * Cloudinary server actually emit — no speculative fallbacks.
 */
export const extractCloudinaryError = (error: any): CloudinaryErrorInfo => {
	const status = (error?.httpCode ?? error?.statusCode ?? error?.response?.status) as
		| number
		| string
		| undefined;
	const headers = (error?.response?.headers ?? error?.cause?.response?.headers) as
		| Record<string, string>
		| undefined;
	const retryAfter = headers?.['retry-after'] ?? headers?.['Retry-After'];
	const cloudinaryMessage =
		(error?.response?.body?.error?.message as string | undefined) ??
		(error?.response?.data?.error?.message as string | undefined) ??
		(headers?.['x-cld-error'] as string | undefined);
	return { status, retryAfter, cloudinaryMessage };
}; 