/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Export config
export * from './config/config.js';
export * from './config/agent-loop-context.js';
export * from './config/memory.js';
export * from './config/defaultModelConfigs.js';
export * from './config/models.js';
export * from './config/constants.js';
export * from './output/types.js';
export * from './output/json-formatter.js';
export * from './output/stream-json-formatter.js';
export * from './policy/types.js';
export * from './policy/policy-engine.js';
export * from './policy/toml-loader.js';
export * from './policy/config.js';
export * from './policy/integrity.js';
export * from './config/extensions/integrity.js';
export * from './config/extensions/integrityTypes.js';
export * from './billing/index.js';
export * from './confirmation-bus/types.js';
export * from './confirmation-bus/message-bus.js';

// Export Commands logic
export * from './commands/extensions.js';
export * from './commands/restore.js';
export * from './commands/init.js';
export * from './commands/memory.js';
export * from './commands/types.js';

// Export Core Logic
export * from './core/baseLlmClient.js';
export * from './core/client.js';
export * from './core/contentGenerator.js';
export * from './core/fakeContentGenerator.js';
export * from './core/loggingContentGenerator.js';
export * from './core/geminiChat.js';
export * from './core/logger.js';
export * from './core/prompts.js';
export * from './core/tokenLimits.js';
export * from './core/turn.js';
export * from './core/geminiRequest.js';
export * from './scheduler/scheduler.js';
export * from './scheduler/types.js';
export * from './scheduler/tool-executor.js';
export * from './scheduler/policy.js';
export * from './core/recordingContentGenerator.js';

// Export Routing
export * from './routing/routingStrategy.js';
export * from './routing/modelRouterService.js';

export * from './fallback/types.js';
export * from './fallback/handler.js';

export * from './code_assist/codeAssist.js';
export * from './code_assist/oauth2.js';
export * from './code_assist/server.js';
export * from './code_assist/setup.js';
export * from './code_assist/types.js';
export * from './code_assist/telemetry.js';
export * from './code_assist/oauth-credential-storage.js'; // AUDITARIA: Export OAuthCredentialStorage for browser-agent credential bridge
export * from './code_assist/admin/admin_controls.js';
export * from './code_assist/admin/mcpUtils.js';
export * from './core/apiKeyCredentialStorage.js';

// Export utilities
export * from './utils/fetch.js';
export { homedir, tmpdir } from './utils/paths.js';
export * from './utils/paths.js';
export * from './utils/checks.js';
export * from './utils/headless.js';
export * from './utils/schemaValidator.js';
export * from './utils/errors.js';
export * from './utils/fsErrorMessages.js';
export * from './utils/exitCodes.js';
export * from './utils/getFolderStructure.js';
export * from './utils/memoryDiscovery.js';
export * from './utils/getPty.js';
export * from './utils/gitIgnoreParser.js';
export * from './utils/gitUtils.js';
export * from './utils/editor.js';
export * from './utils/quotaErrorDetection.js';
export * from './utils/userAccountManager.js';
export * from './utils/authConsent.js';
export * from './utils/googleQuotaErrors.js';
export * from './utils/googleErrors.js';
export * from './utils/fileUtils.js';
export * from './utils/sessionOperations.js';
export * from './utils/planUtils.js';
export * from './utils/approvalModeUtils.js';
export * from './utils/fileDiffUtils.js';
export * from './utils/path-validator.js';
export * from './utils/atCommandUtils.js';
export * from './utils/retry.js';
export * from './utils/shell-utils.js';
export * from './utils/security.js';
export {
  PolicyDecision,
  ApprovalMode,
  PRIORITY_YOLO_ALLOW_ALL,
} from './policy/types.js';
export * from './utils/tool-utils.js';
export * from './utils/tool-visibility.js';
export * from './utils/terminalSerializer.js';
export * from './utils/textUtils.js';
export * from './utils/formatters.js';
export * from './utils/generateContentResponseUtilities.js';
export * from './utils/filesearch/fileSearch.js';
export * from './utils/errorParsing.js';
export * from './utils/fastAckHelper.js';
export * from './utils/workspaceContext.js';
export * from './utils/environmentContext.js';
export * from './utils/ignorePatterns.js';
export * from './utils/partUtils.js';
export * from './utils/promptIdContext.js';
export * from './utils/thoughtUtils.js';
export * from './utils/secure-browser-launcher.js';
export * from './utils/debugLogger.js';
export * from './utils/events.js';
export * from './utils/extensionLoader.js';
export * from './utils/package.js';
export * from './utils/version.js';
export * from './utils/checkpointUtils.js';
export * from './utils/secure-browser-launcher.js';
export * from './utils/apiConversionUtils.js';
export * from './utils/channel.js';
export * from './utils/constants.js';
export * from './utils/providerAvailability.js'; // AUDITARIA_PROVIDER_AVAILABILITY
export * from './providers/providerPreflight.js'; // AUDITARIA_PROVIDER_ONLY
export * from './utils/sessionUtils.js';
export * from './utils/cache.js';
export * from './utils/markdownUtils.js';

// Export services
export * from './services/fileDiscoveryService.js';
export * from './services/gitService.js';
export * from './services/FolderTrustDiscoveryService.js';
export * from './services/chatRecordingService.js';
export * from './services/fileSystemService.js';
export * from './services/sandboxedFileSystemService.js';
export * from './services/modelConfigService.js';
export * from './sandbox/windows/WindowsSandboxManager.js';
export * from './services/sessionSummaryUtils.js';
export {
  startMemoryService,
  validatePatches,
} from './services/memoryService.js';
export { isProjectSkillPatchTarget } from './services/memoryPatchUtils.js';
export * from './context/memoryContextManager.js';
export * from './services/trackerService.js';
export * from './services/trackerTypes.js';
export * from './services/keychainService.js';
export * from './services/keychainTypes.js';
export * from './skills/skillManager.js';
export * from './skills/skillLoader.js';

// Export telemetry
export { logIdeConnection } from './telemetry/loggers.js';
export { IdeConnectionEvent, IdeConnectionType } from './telemetry/types.js';

// Export IDE specific logic
export * from './ide/ide-client.js';
export * from './ide/ideContext.js';
export * from './ide/ide-installer.js';
export {
  IDE_DEFINITIONS,
  type IdeInfo,
  isCloudShell,
} from './ide/detect-ide.js';
export * from './ide/constants.js';
export * from './ide/types.js';
export {
  createProxyAwareFetch,
  getConnectionConfigFromFile,
  getPortFromEnv,
  type ConnectionConfig,
} from './ide/ide-connection-utils.js';
export { getIdeProcessInfo } from './ide/process-utils.js';

// Export Shell Execution Service
export * from './services/shellExecutionService.js';
export * from './services/sandboxManager.js';

// Export Execution Lifecycle Service
export * from './services/executionLifecycleService.js';

// Export Injection Service
export * from './config/injectionService.js';

// Export base tool definitions
export * from './tools/tools.js';
export * from './tools/tool-error.js';
export * from './tools/tool-registry.js';
export * from './tools/tool-names.js';
export * from './resources/resource-registry.js';

// Export prompt logic
export * from './prompts/mcp-prompts.js';

// Export agent definitions
export * from './agents/types.js';
export * from './agents/agentLoader.js';
export * from './agents/local-executor.js';
export * from './agents/agent-scheduler.js';

// Export browser session management
export { resetBrowserSession } from './agents/browser/browserAgentFactory.js';
// Export agent session interface
export * from './agent/agent-session.js';
export * from './agent/legacy-agent-session.js';
export * from './agent/event-translator.js';
export * from './agent/content-utils.js';
export * from './agent/tool-display-utils.js';
// Agent event types — namespaced to avoid collisions with existing exports
export type {
  AgentEvent,
  AgentEventCommon,
  AgentEventData,
  AgentEnd,
  AgentEvents as AgentEventMap,
  AgentEventType,
  AgentProtocol,
  AgentSend,
  AgentStart,
  AgentMessage,
  ContentPart,
  ErrorData,
  StreamEndReason,
  Trajectory,
  Unsubscribe,
  Usage as AgentUsage,
  WithMeta,
  ToolRequest,
  ToolResponse,
  ToolUpdate,
  ToolDisplay,
  DisplayText,
  DisplayDiff,
  DisplayContent,
} from './agent/types.js';

// Export specific tool logic
export * from './tools/read-file.js';
export * from './tools/ls.js';
export * from './tools/grep.js';
export * from './tools/ripGrep.js';
export * from './tools/glob.js';
export * from './tools/edit.js';
export * from './tools/write-file.js';
export * from './tools/web-fetch.js';
export * from './tools/memoryTool.js';
export * from './tools/shell.js';
export * from './tools/web-search.js';
export * from './tools/read-many-files.js';
export * from './tools/mcp-client.js';
export * from './tools/mcp-tool.js';
export * from './tools/write-todos.js';
export * from './tools/trackerTools.js';
export * from './tools/activate-skill.js';
export * from './tools/ask-user.js';
export * from './tools/context-management.js'; // Custom Auditaria Feature: context.management.ts tool
export * from './tools/collaborative-writing.js'; // AUDITARIA_COLLABORATIVE_WRITING - Auditaria Custom Feature
export * from './tools/knowledge-search.js'; // AUDITARIA_LOCAL_SEARCH - Auditaria Custom Feature
export * from './tools/knowledge-index.js'; // AUDITARIA_LOCAL_SEARCH - Auditaria Custom Feature
export * from './tools/search-response-formatter.js'; // AUDITARIA_LOCAL_SEARCH - Search Response Formatter
export * from './services/search-service.js'; // AUDITARIA_LOCAL_SEARCH - Search Service Manager

// MCP OAuth
export { MCPOAuthProvider } from './mcp/oauth-provider.js';
export type {
  OAuthToken,
  OAuthCredentials,
} from './mcp/token-storage/types.js';
export { MCPOAuthTokenStorage } from './mcp/oauth-token-storage.js';
export type { MCPOAuthConfig } from './mcp/oauth-provider.js';
export type {
  OAuthAuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
  OAuthUrlValidationOptions,
} from './mcp/oauth-utils.js';
export {
  OAuthUtils,
  OAuthSecurityError,
  isLoopbackUrl,
  validateOAuthEndpointUrl,
} from './mcp/oauth-utils.js';

// Export telemetry functions
export * from './telemetry/index.js';
export * from './telemetry/billingEvents.js';
export { logBillingEvent } from './telemetry/loggers.js';
export * from './telemetry/constants.js';
export { createSessionId } from './utils/session.js';
export * from './utils/compatibility.js';
export * from './utils/browser.js';
export { Storage } from './config/storage.js';

// Export i18n functions
export * from './i18n/index.js';

// Export pathReader for @file injection support
export * from './utils/pathReader.js';

// Export hooks system
export * from './hooks/index.js';

// Export hook types
export * from './hooks/types.js';

// Export stdio utils
export * from './utils/stdio.js';
export * from './utils/terminal.js';
export * from './services/worktreeService.js';

// Export voice utilities
export * from './voice/responseFormatter.js';

// Export types from @google/genai
export type { Content, Part, FunctionCall } from '@google/genai';

// AUDITARIA_CLAUDE_PROVIDER_START
export type {
  ProviderConfig,
  CodexReasoningEffort, // AUDITARIA_CODEX_PROVIDER
  ProviderReasoningEffort, // AUDITARIA_PROVIDER_EFFORT
  ReasoningEffortProviderType, // AUDITARIA_PROVIDER_EFFORT
  ReasoningEffortDisplay, // AUDITARIA_PROVIDER_EFFORT
  ProviderDriver,
  ProviderEvent,
  ExternalMCPServerConfig,
  // AUDITARIA_CLAUDE_PROVIDER: Phase-1 interactive-prompt event shapes for UI
  InteractivePromptKind,
  InteractivePromptOption,
  InteractivePromptQuestion,
  InteractivePromptStartEvent,
  InteractivePromptResolvedEvent,
  InteractivePromptAnswer,
  InteractivePromptResponse,
  // AUDITARIA_CLAUDE_PROVIDER: external (terminal / system-initiated) turns
  ExternalTurn,
  ExternalTurnSource,
  ExternalTurnCapableDriver,
  ProviderNotice,
  ProviderDriverStatus,
  ProviderRecoveryCapableDriver,
} from './providers/types.js';
export { ProviderEventType } from './providers/types.js'; // AUDITARIA_SESSION_MANAGEMENT
export {
  CODEX_REASONING_EFFORTS,
  CODEX_SUPPORTED_REASONING_EFFORTS_BY_MODEL,
  getSupportedCodexReasoningEfforts,
  clampCodexReasoningEffortForModel,
  // AUDITARIA_PROVIDER_EFFORT: provider-agnostic reasoning effort
  PROVIDER_REASONING_EFFORTS,
  CLAUDE_REASONING_EFFORTS,
  COPILOT_REASONING_EFFORTS,
  DEFAULT_REASONING_EFFORT_BY_PROVIDER,
  providerSupportsReasoningEffort,
  isProviderReasoningEffort,
  getSupportedReasoningEfforts,
  clampReasoningEffortForProvider,
  getReasoningEffortDisplay,
  CLAUDE_MODEL_IDS, // AUDITARIA_AGENT_SESSION
  CODEX_MODEL_IDS, // AUDITARIA_AGENT_SESSION
  getCodexModelIds, // AUDITARIA_CODEX_PROVIDER: live catalog, static fallback
  COPILOT_MODEL_IDS, // AUDITARIA_COPILOT_PROVIDER
  AGY_MODEL_IDS, // AUDITARIA_AGY_PROVIDER
} from './providers/types.js';
export {
  ProviderManager,
  sanitizeHistoryForProviderSwitch,
} from './providers/providerManager.js';
// AUDITARIA_PROVIDER_TERMINAL: provider-agnostic web-terminal mirror singleton
// (formerly claudePtyMirror — generalized for Claude/Copilot/Codex/agy PTYs)
export { providerPtyMirror } from './providers/terminal/ptyMirror.js';
// AUDITARIA_CLAUDE_PROVIDER: process-wide bus for provider turns the UI did
// not start (typed in the web terminal / auto-continued) + provider notices
export {
  providerTurnBus,
  type ManagedExternalTurn,
} from './providers/externalTurnBus.js';
// AUDITARIA_CLAUDE_PROVIDER: readable line for Claude's self-submitted
// `<task-notification>` prompts (async sub-agent / background task done)
export { describeSystemPrompt } from './providers/claude/claudeTurnObserver.js';
// AUDITARIA_AGENT_SESSION: one live model list shared by /model and external agents
export {
  getProviderModelIds,
  getAllProviderModelIds,
  providerOfModelId,
  PROVIDER_MODEL_KEYS,
  type ProviderModelKey,
} from './providers/providerModelIds.js';
// AUDITARIA_PROVIDER_AVAILABILITY: shell-free executable resolution
export {
  findOnPath,
  resolveNpmShim,
  resolveSpawnSpec,
  type SpawnSpec,
} from './utils/resolveExecutable.js';
// AUDITARIA_PROVIDER_TERMINAL: headless screen oracle for the web viewer's
// "Live screen" mode (duplication-immune snapshots of the provider TUI)
export { ProviderScreenMirror } from './providers/terminal/screenMirror.js';
// AUDITARIA_HIVE_FEATURE: independent peers on shared MCP servers.
export {
  registerHiveMcpBridge,
  type HiveMcpBridge,
} from './providers/mcp-bridge/hiveMcpBridge.js';
// AUDITARIA_HIVE_FEATURE: core→cli transport seam for the hive tools
export { HIVE_CAPABILITIES_GUIDE } from './tools/hive-instructions.js';
export {
  registerHiveTransport,
  getHiveTransport,
  registerHiveConnector,
} from './tools/hive.js';
export type {
  HiveTransport,
  HiveConnectParams,
  HiveSendParams,
  HiveStatusParams,
  HiveCheckParams,
  HiveFetchParams,
  HiveObjectParams,
} from './tools/hive.js';
// AUDITARIA_ARTIFACTS_START: store, service and tool display types for the CLI/web layers
export {
  ArtifactStore,
  ArtifactStoreError,
  UNSERVED_CAPABILITIES,
} from './artifacts/artifactStore.js';
export { ArtifactService } from './artifacts/artifactService.js';
export { exportHtml } from './artifacts/export/index.js';
export {
  saveExport,
  SHAREPOINT_INSTRUCTIONS,
} from './artifacts/export/saveExport.js';
export type {
  ExportOptions,
  ExportResult,
  ExportReport,
  SavedExport,
} from './artifacts/export/types.js';
export type { ArtifactHost } from './artifacts/artifactService.js';
export {
  artifactHostname,
  artifactIdFromHostname,
  artifactIdFromViewerPath,
  artifactUrl,
  viewerUrl,
  isArtifactId,
  parseArtifactReference,
} from './artifacts/artifactPaths.js';
export {
  MAX_SITE_BYTES,
  MAX_SITE_FILES,
  RESERVED_SITE_NAMES,
  SITE_ENTRY,
  SiteError,
  collectSite,
  isSiteHtml,
  listSiteFiles,
  resolveSiteFile,
  stripDocumentShell,
} from './artifacts/site.js';
export type { SiteErrorCode } from './artifacts/site.js';
export type { SiteFile, SiteInput, SiteSummary } from './artifacts/types.js';
export {
  MARKDOWN_STYLE,
  extractTitle,
  renderMarkdown,
  usesMermaid,
  wrapDocument,
  unwrapDocument,
} from './artifacts/htmlShell.js';
export type {
  ArtifactId,
  ArtifactRecord,
  ArtifactSummary,
  ArtifactVersion,
  PublishOutcome,
} from './artifacts/types.js';
export {
  CommentStore,
  CommentError,
  needsAgentReply,
} from './artifacts/comments.js';
export type {
  CommentThread,
  CommentMessage,
  CommentAnchor,
} from './artifacts/comments.js';
export {
  AssetStore,
  AssetError,
  ASSET_TYPES,
  isAssetId,
} from './artifacts/assets.js';
export type { AssetRecord } from './artifacts/assets.js';
export {
  SampleError,
  MAX_PROMPT_BYTES as SAMPLE_MAX_PROMPT_BYTES,
  createSampler,
} from './artifacts/sampleExecutor.js';
export type {
  Sampler,
  SampleRequest,
  SampleResult,
  ModelTier,
} from './artifacts/sampleExecutor.js';
export { ArtifactDb } from './artifacts/dbStore.js';
export type { AcquireResult, BatchWrite } from './artifacts/dbStore.js';
export {
  DbError,
  MAX_SUBSCRIPTIONS_PER_VIEW,
  collectionOf,
  idOf,
  mayAccess,
  normalizeQuerySpec,
  validateRules,
} from './artifacts/dbEngine.js';
export type {
  AccessRule,
  QuerySpec,
  StoredDoc,
  Viewer,
} from './artifacts/dbEngine.js';
export { tryParseArtifactDisplay } from './tools/artifact.js';
export type { ArtifactDisplayData } from './tools/artifact.js';
// AUDITARIA_ARTIFACTS_END
export { SessionRegistry } from './providers/session-registry.js'; // AUDITARIA_SESSION_MANAGEMENT
export type { SessionRecord } from './providers/session-registry.js'; // AUDITARIA_SESSION_MANAGEMENT
export type { ToolDisplayInfo } from './providers/mcp-bridge/toolExecutorServer.js'; // AUDITARIA: Display metadata for bridgeable tools
export {
  getCopilotModelUsage,
  getCopilotModelCost,
  getCopilotModelDisplayName,
  formatCopilotModelCost,
  getCachedCopilotModels,
  refreshCopilotModelsCache,
} from './providers/copilot/copilotCLIDriver.js'; // AUDITARIA_COPILOT_PROVIDER
export {
  getCodexCatalogModels,
  getCodexCatalogEfforts,
  getCodexModelDisplayName,
  resetCodexCatalogCache,
} from './providers/codex/codexModelCatalog.js'; // AUDITARIA_CODEX_PROVIDER
export type { CodexCatalogModel } from './providers/codex/codexModelCatalog.js'; // AUDITARIA_CODEX_PROVIDER
export {
  AGY_MODEL_DISPLAY,
  getAgyModelDisplayName,
} from './providers/agy/agyCLIDriver.js'; // AUDITARIA_AGY_PROVIDER
export {
  getAuditContext,
  getAuditPreamble,
  getAuditMandates,
  getAuditWorkflows,
  getExternalProviderLanguageInstructions,
} from './prompts/snippets.js';
// AUDITARIA_CLAUDE_PROVIDER_END

// AUDITARIA_OPENAI_COMPAT_START
export {
  loadCustomProviders,
  getCustomProviderContextWindow,
} from './providers/openai-compat/index.js';
export type {
  CustomProviderConfig,
  ProviderModelConfig,
} from './providers/openai-compat/index.js';
// AUDITARIA_OPENAI_COMPAT_END

// AUDITARIA_REWIND_START
export { FileCheckpointManager } from './file-checkpoints/index.js';
export type { FileCheckpointDiffStats } from './file-checkpoints/index.js';
export {
  listClaudeSessions,
  validateClaudeSessionId,
  buildClaudeSessionSummary,
  getClaudeProjectDirHash,
} from './providers/claude/claudeSessionBrowser.js';
export type { ClaudeSessionInfo } from './providers/claude/claudeSessionBrowser.js';
export { loadClaudeSessionAsContent } from './providers/claude/claudeSessionLoader.js';
// AUDITARIA_REWIND_END

// Export context types and profiles
export * from './context/types.js';
export { SnapshotGenerator } from './context/utils/snapshotGenerator.js';
export * from './context/graph/types.js';

export { generalistProfile as legacyGeneralistProfile } from './context/profiles.js';
export {
  generalistProfile,
  stressTestProfile,
} from './context/config/profiles.js';

// Export trust utility
export * from './utils/trust.js';

// Export voice utilities
export * from './voice/audioRecorder.js';
export * from './voice/transcriptionProvider.js';
export * from './voice/geminiLiveTranscriptionProvider.js';
export * from './voice/whisperTranscriptionProvider.js';
export * from './voice/transcriptionFactory.js';
export * from './voice/whisperModelManager.js';
export { isBinaryAvailable } from './utils/binaryCheck.js';
// AUDITARIA_AGY_PROVIDER: live model list
export {
  getCachedAgyModels,
  refreshAgyModelsCache,
  parseAgyModelsOutput,
} from './providers/agy/agyModelCatalog.js';
export type { AgyModelEntry } from './providers/agy/agyModelCatalog.js';

// AUDITARIA_WORKFLOW_START
export { WorkflowService } from './workflow/workflowService.js';
export type {
  WorkflowNotice,
  WorkflowServiceEvents,
} from './workflow/workflowService.js';
export type {
  WorkflowRunRecord,
  WorkflowRunSummary,
} from './workflow/taskRegistry.js';
export type {
  WorkflowMeta,
  WorkflowProgressEvent,
  WorkflowRunStatus,
  WorkflowRunState,
} from './workflow/types.js';
export { readJournalLines } from './workflow/journal.js';
export {
  tryParseWorkflowDisplay,
  workflowPhaseGroups,
  workflowUsageLabel,
} from './workflow/display.js';
export type { WorkflowAgentRow } from './workflow/display.js';
export { parseWorkflowMeta } from './workflow/scriptParser.js';
export { savedWorkflowDir } from './workflow/namedWorkflows.js';
export type { WorkflowDisplayData } from './workflow/display.js';
// AUDITARIA_WORKFLOW_END

// AUDITARIA: Native provider session interoperability.
export { externalSessionProviders } from './providers/externalSession.js';
export type {
  ExternalSessionInfo,
  ResumableExternalProvider,
} from './providers/externalSession.js';
export {
  listCodexSessions,
  validateCodexSessionId,
} from './providers/codex/codexSessionBrowser.js';
export { loadCodexSessionAsContent } from './providers/codex/codexSessionLoader.js';
// AUDITARIA_WORKFLOW: Detail shared by the terminal picker and web panel.
export type { WorkflowAgentDetail } from './workflow/agentTranscript.js';

// AUDITARIA: Shared context/session ownership for core and UI.
export { getProviderCapabilities } from './providers/providerCapabilities.js';
export type { ProviderCapabilities } from './providers/providerCapabilities.js';
