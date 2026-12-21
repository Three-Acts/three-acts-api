import type { CreateRecordBody, ListRecordsOptions } from "../../../../domains/cms-schema/index.js";
import { publishStatuses } from "../../../../domains/cms-schema/index.js";
import { ApiError, ok, readJsonBody, withApi } from "../../../../services/http.js";
import { requireCollectionAccess } from "../../../../services/auth/operations.js";
import { assertInputFields, createRecord, listRecords } from "../../../../services/cms/service.js";
import { readPageRoutes } from "../../../../services/cms/page-routes.js";

const readStringParam = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const readIntParam = (value: unknown, name: string): number | undefined => {
  const raw = readStringParam(value);
  if (raw === undefined) {
    return undefined;
  }

  if (!/^-?\d+$/.test(raw)) {
    throw new ApiError(400, "invalid_query", `${name} must be an integer.`);
  }

  return Number(raw);
};

/**
 * GET  /api/cms/collections/:collectionId/records?search&sortKey&sortDirection&limit&offset -> ListRecordsResult
 * POST /api/cms/collections/:collectionId/records  body CreateRecordBody -> CmsRecord
 */
export default withApi(["GET", "POST"], async (request, response) => {
  requireCollectionAccess(request);
  if (request.query.collectionId === "form-submissions") response.setHeader("Cache-Control", "no-store");

  const collectionId = readStringParam(request.query.collectionId);
  if (!collectionId) {
    throw new ApiError(400, "invalid_query", "collectionId is required.");
  }

  if (request.method === "GET") {
    const search = readStringParam(request.query.search);
    const sortKey = readStringParam(request.query.sortKey);
    const sortDirectionRaw = readStringParam(request.query.sortDirection);

    if (sortDirectionRaw !== undefined && sortDirectionRaw !== "asc" && sortDirectionRaw !== "desc") {
      throw new ApiError(400, "invalid_query", "sortDirection must be 'asc' or 'desc'.");
    }

    const limit = readIntParam(request.query.limit, "limit");
    const offset = readIntParam(request.query.offset, "offset");
    const publishStatus = publishStatuses.find((status) => status === request.query.publishStatus);
    if (request.query.publishStatus !== undefined && !publishStatus) {
      throw new ApiError(400, "invalid_query", "Unknown publish status.");
    }
    const articlePage = request.query.articlePage === "1";
    if (request.query.articlePage !== undefined && (!articlePage || collectionId !== "articles" ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
      (sortKey && !["title", "modifiedAt", "createdAt"].includes(sortKey)))) {
      throw new ApiError(400, "invalid_query", "Invalid article page.");
    }

    const options: ListRecordsOptions = {
      ...(articlePage && { articlePage }),
      ...(publishStatus && { publishStatus }),
      search: search || undefined,
      sort: sortKey ? { key: sortKey, direction: sortDirectionRaw === "asc" ? "asc" : "desc" } : undefined,
      limit,
      offset
    };

    const result = await listRecords(collectionId, options);
    if (request.query.pageRoutes === "1" && collectionId === "page-settings") {
      result.pageRoutes = await readPageRoutes();
    }
    ok(response, result);
    return;
  }

  const body = readJsonBody<CreateRecordBody>(request);
  if (request.query.strictFields === "1") assertInputFields(collectionId, [body.values]);
  ok(response, await createRecord(collectionId, body.values));
}, "required");
