import { ToolMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import path from "node:path";
import {
  createFilesystemMiddleware,
  type BackendProtocolV2,
  type FilesystemPermission,
} from "deepagents";
import { createMiddleware, tool, type AnyAgentMiddleware } from "langchain";
import { z } from "zod";
import { EvidenceResourceError, GroundingError } from "../../core/errors.js";
import { GroundedWikiSession } from "./session.js";

/**
 * Runtime schema for one transient prose-to-evidence grounding entry.
 */
const GroundingSchema = z
  .object({
    text: z
      .string()
      .min(1)
      .describe(
        "Exact factual prose that occurs uniquely in the resulting page.",
      ),
    evidence: z
      .array(z.string().min(1))
      .min(1)
      .describe("Repository evidence such as repo://src/queue.ts#dequeue."),
  })
  .strict();

/**
 * Framework-facing pieces that make normal filesystem tools grounding-aware.
 */
export interface GroundedFilesystemIntegration {
  /**
   * Filesystem implementation and read-warning observer.
   */
  middleware: [
    ReturnType<typeof createFilesystemMiddleware>,
    AnyAgentMiddleware,
  ];

  /**
   * Additional filesystem operations absent from upstream middleware.
   */
  tools: StructuredToolInterface[];
}

/**
 * Creates the complete DeepAgents integration for grounded OpenWiki files.
 *
 * DeepAgents exposes filesystem operations through middleware but does not let
 * a backend extend the `write_file` or `edit_file` schemas. This factory keeps
 * that framework detail in one place: it replaces those two tools, observes
 * successful reads, and adds the missing `delete_file` operation.
 *
 * @param backend - Guarded backend used by all filesystem operations.
 * @param session - Run-scoped grounded document session.
 * @param permissions - Filesystem permission rules applied to mutations.
 * @returns Tools and middleware to spread into `createDeepAgent`.
 */
export function createGroundedFilesystemIntegration(
  backend: BackendProtocolV2,
  session: GroundedWikiSession,
  permissions: FilesystemPermission[] = [],
): GroundedFilesystemIntegration {
  return {
    middleware: [
      createGroundedFilesystemMiddleware(backend, session, permissions),
      createGroundingReadMiddleware(session),
    ],
    tools: [createGroundedDeleteFileTool(backend, session, permissions)],
  };
}

/**
 * Replaces write and edit while retaining all other filesystem tools.
 *
 * @param backend - Guarded backend used by filesystem operations.
 * @param session - Run-scoped grounded document session.
 * @param permissions - Permission rules retained from the upstream tools.
 * @returns DeepAgents filesystem middleware with grounded mutations.
 */
function createGroundedFilesystemMiddleware(
  backend: BackendProtocolV2,
  session: GroundedWikiSession,
  permissions: FilesystemPermission[] = [],
): ReturnType<typeof createFilesystemMiddleware> {
  const base = createFilesystemMiddleware({
    backend,
    permissions,
  });
  const replacements = new Map<string, StructuredToolInterface>([
    ["write_file", createGroundedWriteTool(backend, session, permissions)],
    ["edit_file", createGroundedEditTool(backend, session, permissions)],
  ]);

  return {
    ...base,
    name: "FilesystemMiddleware",
    tools: (base.tools ?? []).map(
      (filesystemTool) =>
        replacements.get(filesystemTool.name) ?? filesystemTool,
    ),
  } as ReturnType<typeof createFilesystemMiddleware>;
}

/**
 * Appends exact stale grounding warnings to successful read results.
 *
 * @param session - Run-scoped grounded document session.
 * @returns Middleware that augments successful `read_file` calls.
 */
function createGroundingReadMiddleware(session: GroundedWikiSession) {
  return createMiddleware({
    name: "OpenWikiGroundingReadMiddleware",
    wrapToolCall: async (request, handler) => {
      const result = await handler(request);
      if (request.toolCall.name !== "read_file") return result;
      const filePath = getFilePath(request.toolCall.args);
      if (!filePath) return result;
      const warnings = await session.getReadWarnings(filePath);
      return warnings ? appendWarning(result, warnings) : result;
    },
  });
}

/**
 * Creates `delete_file` with automatic grounding sidecar deletion.
 *
 * @param backend - Guarded backend used for deletion.
 * @param session - Run-scoped grounded document session.
 * @param permissions - Permission rules applied before deletion.
 * @returns Grounding-aware deletion tool.
 */
function createGroundedDeleteFileTool(
  backend: BackendProtocolV2,
  session: GroundedWikiSession,
  permissions: FilesystemPermission[] = [],
): StructuredToolInterface {
  return tool(
    async ({ file_path }, runtime) => {
      try {
        const permissionError = checkWritePermission(permissions, file_path);
        if (permissionError)
          return toolError("delete_file", runtime, permissionError);
        const result = await session.delete(backend, file_path);
        if (result.error)
          return toolError("delete_file", runtime, result.error);
        return toolSuccess(
          "delete_file",
          runtime,
          `Successfully deleted '${file_path}'`,
          (result as DeleteResultWithMetadata).metadata,
        );
      } catch (error) {
        return recoverableToolError("delete_file", runtime, error);
      }
    },
    {
      name: "delete_file",
      description:
        "Delete a generated file. Deleting an OpenWiki Markdown page automatically deletes its internal grounding state.",
      schema: z.object({
        file_path: z.string().min(1).describe("Absolute path to delete."),
      }),
    },
  ) as StructuredToolInterface;
}

/**
 * Creates `write_file` with transient grounding in the same call.
 *
 * @param backend - Guarded backend used for writes.
 * @param session - Run-scoped grounded document session.
 * @param permissions - Permission rules applied before writes.
 * @returns Grounding-aware write tool.
 */
function createGroundedWriteTool(
  backend: BackendProtocolV2,
  session: GroundedWikiSession,
  permissions: FilesystemPermission[],
): StructuredToolInterface {
  return tool(
    async ({ file_path, content, grounding }, runtime) => {
      try {
        const permissionError = checkWritePermission(permissions, file_path);
        if (permissionError)
          return toolError("write_file", runtime, permissionError);
        const result = await session.write(
          backend,
          file_path,
          content,
          grounding,
        );
        if (result.error) return toolError("write_file", runtime, result.error);
        return toolSuccess(
          "write_file",
          runtime,
          `Successfully wrote to '${file_path}'`,
          result.metadata,
        );
      } catch (error) {
        return recoverableToolError("write_file", runtime, error);
      }
    },
    {
      name: "write_file",
      description:
        "Write a file. Every call must include grounding. For OpenWiki Markdown, pair each newly grounded exact prose quote with repository evidence. Existing grounded prose that survives unchanged is preserved automatically; use grounding: [] for non-factual or style-only writes.",
      schema: z.object({
        file_path: z
          .string()
          .describe("Absolute path where the file should be written."),
        content: z
          .string()
          .default("")
          .describe("Complete resulting file content."),
        grounding: z
          .array(GroundingSchema)
          .describe(
            "Required grounding for factual prose authored or refreshed by this write. Pass [] when no factual prose is introduced or refreshed.",
          ),
      }),
    },
  ) as StructuredToolInterface;
}

/**
 * Creates `edit_file` with transient grounding in the same call.
 *
 * @param backend - Guarded backend used for edits.
 * @param session - Run-scoped grounded document session.
 * @param permissions - Permission rules applied before edits.
 * @returns Grounding-aware edit tool.
 */
function createGroundedEditTool(
  backend: BackendProtocolV2,
  session: GroundedWikiSession,
  permissions: FilesystemPermission[],
): StructuredToolInterface {
  return tool(
    async (
      { file_path, old_string, new_string, replace_all, grounding },
      runtime,
    ) => {
      try {
        const permissionError = checkWritePermission(permissions, file_path);
        if (permissionError)
          return toolError("edit_file", runtime, permissionError);
        const result = await session.edit(
          backend,
          file_path,
          old_string,
          new_string,
          replace_all,
          grounding,
        );
        if (result.error) return toolError("edit_file", runtime, result.error);
        return toolSuccess(
          "edit_file",
          runtime,
          `Successfully replaced ${result.occurrences ?? 1} occurrence(s) in '${file_path}'`,
          result.metadata,
        );
      } catch (error) {
        return recoverableToolError("edit_file", runtime, error);
      }
    },
    {
      name: "edit_file",
      description:
        "Replace exact text in a file. Every call must include grounding. For OpenWiki Markdown, grounding describes factual prose introduced or refreshed in new_string. Grounded prose outside the edit is preserved automatically; use grounding: [] for a non-factual/style-only edit.",
      schema: z.object({
        file_path: z.string().describe("Absolute path to the file to edit."),
        old_string: z.string().describe("Exact text to replace."),
        new_string: z.string().describe("Replacement text."),
        replace_all: z.boolean().optional().default(false),
        grounding: z
          .array(GroundingSchema)
          .describe(
            "Required grounding for factual prose introduced or refreshed by this edit. Pass [] for a non-factual or style-only edit.",
          ),
      }),
    },
  ) as StructuredToolInterface;
}

/**
 * Minimal runtime shape needed to associate a ToolMessage with its call.
 */
type ToolRuntimeLike = { toolCall?: { id?: string } };

/**
 * Optional backend metadata retained in a successful deletion result.
 */
type DeleteResultWithMetadata = { metadata?: Record<string, unknown> };

/**
 * Creates the successful ToolMessage shape expected by DeepAgents.
 *
 * @param name - Filesystem tool name.
 * @param runtime - Active tool runtime.
 * @param content - Human-readable success message.
 * @param metadata - Optional backend result metadata.
 * @returns Successful ToolMessage.
 */
function toolSuccess(
  name: string,
  runtime: ToolRuntimeLike,
  content: string,
  metadata?: Record<string, unknown>,
): ToolMessage {
  return new ToolMessage({
    content,
    metadata,
    name,
    tool_call_id: runtime.toolCall?.id ?? name,
  });
}

/**
 * Creates a retryable model-facing filesystem tool error.
 *
 * @param name - Filesystem tool name.
 * @param runtime - Active tool runtime.
 * @param content - Human-readable failure detail.
 * @returns Failed ToolMessage.
 */
function toolError(
  name: string,
  runtime: ToolRuntimeLike,
  content: string,
): ToolMessage {
  return new ToolMessage({
    content,
    name,
    status: "error",
    tool_call_id: runtime.toolCall?.id ?? name,
  });
}

/**
 * Returns deterministic authoring failures while preserving operational
 * errors.
 *
 * @param name - Filesystem tool name.
 * @param runtime - Active tool runtime.
 * @param error - Unknown failure raised by the grounded operation.
 * @returns Failed ToolMessage for a model-correctable error.
 */
function recoverableToolError(
  name: string,
  runtime: ToolRuntimeLike,
  error: unknown,
): ToolMessage {
  if (
    error instanceof GroundingError ||
    error instanceof EvidenceResourceError ||
    error instanceof z.ZodError
  ) {
    return toolError(name, runtime, error.message);
  }
  throw error;
}

/**
 * Safely extracts a virtual file path from an intercepted tool call.
 *
 * @param input - Unknown tool argument value.
 * @returns Virtual file path when present.
 */
function getFilePath(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const candidate = input as { file_path?: unknown };
  return typeof candidate.file_path === "string"
    ? candidate.file_path
    : undefined;
}

/**
 * Appends warnings across the result shapes supported by LangChain middleware.
 *
 * @param result - Successful read result returned by downstream middleware.
 * @param warning - Formatted grounding warning block.
 * @returns Original result with the warning appended in place.
 */
function appendWarning<Result>(result: Result, warning: string): Result {
  if (Array.isArray(result)) {
    result.push({ type: "text", text: warning });
    return result;
  }
  if (ToolMessage.isInstance(result)) {
    appendToToolMessage(result, warning);
    return result;
  }
  if (typeof result === "object" && result !== null && "update" in result) {
    const update = (result as { update?: unknown }).update;
    if (typeof update === "object" && update !== null && "messages" in update) {
      const messages = (update as { messages?: unknown }).messages;
      if (Array.isArray(messages)) {
        const message = messages.find((candidate) =>
          ToolMessage.isInstance(candidate),
        );
        if (message) appendToToolMessage(message, warning);
      }
    }
  }
  return result;
}

/**
 * Mutates one successful ToolMessage to include grounding warnings.
 *
 * @param message - Candidate successful ToolMessage.
 * @param warning - Formatted grounding warning block.
 */
function appendToToolMessage(message: ToolMessage, warning: string): void {
  if (message.status === "error") return;
  message.content =
    typeof message.content === "string"
      ? `${message.content}\n\n${warning}`
      : [...message.content, { type: "text", text: warning }];
}

/**
 * Applies the write rules that the replaced upstream tools would enforce.
 *
 * @param permissions - Active filesystem permission rules.
 * @param filePath - Candidate virtual mutation path.
 * @returns Error text when the mutation is denied.
 */
function checkWritePermission(
  permissions: readonly FilesystemPermission[],
  filePath: string,
): string | undefined {
  const slashed = filePath.replaceAll("\\", "/");
  if (
    !slashed.startsWith("/") ||
    slashed.split("/").some((segment) => segment === ".." || segment === "~")
  ) {
    return `Error: invalid absolute filesystem path: ${filePath}`;
  }
  const canonical = path.posix.normalize(slashed);
  const rule = permissions.find(
    (candidate) =>
      candidate.operations.includes("write") &&
      candidate.paths.some((pattern) => matchesGlob(canonical, pattern)),
  );
  return rule?.mode === "deny"
    ? `Error: permission denied for write on ${canonical}`
    : undefined;
}

/**
 * Matches the restricted glob subset used by DeepAgents permission rules.
 *
 * @param filePath - Canonical virtual path.
 * @param pattern - Permission glob pattern.
 * @returns Whether the pattern matches the path.
 */
function matchesGlob(filePath: string, pattern: string): boolean {
  return expandBraces(pattern).some((expanded) => {
    let source = "^";
    for (let index = 0; index < expanded.length; index += 1) {
      const character = expanded[index];
      if (character === "*" && expanded[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else if (character === "*") {
        source += "[^/]*";
      } else {
        source += character.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
      }
    }
    return new RegExp(`${source}$`, "u").test(filePath);
  });
}

/**
 * Expands simple comma-separated braces in one permission pattern.
 *
 * @param pattern - Permission pattern that may contain braces.
 * @returns Fully expanded patterns.
 */
function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]+)\}/u.exec(pattern);
  if (!match || match.index === undefined) return [pattern];
  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + match[0].length);
  return match[1]
    .split(",")
    .flatMap((choice) => expandBraces(`${before}${choice}${after}`));
}
