import createError from '@fastify/error'

// Keep in sync with packages/basic/lib/errors.js
export const exitCodes = {
  MANAGER_MESSAGE_HANDLING_FAILED: 11,
  MANAGER_SOCKET_ERROR: 11,
  PROCESS_UNHANDLED_ERROR: 20,
  PROCESS_MESSAGE_HANDLING_FAILED: 21,
  PROCESS_SOCKET_ERROR: 22
}

export const ERROR_PREFIX = 'PLT_RUNTIME'

export const PackageVersionMismatchError = createError(`${ERROR_PREFIX}_PACKAGE_VERSION_MISMATCH`, '%s')

export const AddressInUseError = createError(
  `${ERROR_PREFIX}_EADDR_IN_USE`,
  'Port %d is already in use by applications "%s" and "%s"'
)
export const ApplicationsPortsOverlapError = createError(
  `${ERROR_PREFIX}_APPLICATIONS_PORTS_OVERLAP`,
  'The applications "%s" (%s) and "%s" (%s) are both configured to listen on port %d. Applications cannot share a port: change one of the ports or make them listen on different hostnames.'
)
export const WorkerAddressInUseError = createError(
  `${ERROR_PREFIX}_WORKER_EADDR_IN_USE`,
  'Port %d is already in use by another worker of the application "%s". Multiple workers can share a port only when the reusePort feature is available in your OS, otherwise set "server.portAssignment" to "perWorkerIncrement" in the application configuration or use a single worker.'
)
export const RuntimeExitedError = createError(
  `${ERROR_PREFIX}_RUNTIME_EXIT`,
  'The runtime exited before the operation completed'
)
export const RuntimeAbortedError = createError(`${ERROR_PREFIX}_RUNTIME_ABORT`, 'The runtime aborted the operation')
// The following two use the same code as we only need to differentiate the label
export const ApplicationExitedError = createError(
  `${ERROR_PREFIX}_APPLICATION_EXIT`,
  'The application "%s" exited prematurely with error code %d'
)
export const WorkerExitedError = createError(
  `${ERROR_PREFIX}_APPLICATION_WORKER_EXIT`,
  'The worker %s of the application "%s" exited prematurely with error code %d'
)
export const UnknownRuntimeAPICommandError = createError(
  `${ERROR_PREFIX}_UNKNOWN_RUNTIME_API_COMMAND`,
  'Unknown Runtime API command "%s"'
)
export const ApplicationNotFoundError = createError(
  `${ERROR_PREFIX}_APPLICATION_NOT_FOUND`,
  'Application %s not found. Available applications are: %s'
)
export const WorkerNotFoundError = createError(
  `${ERROR_PREFIX}_WORKER_NOT_FOUND`,
  'Worker %s of application %s not found. Available workers are: %s'
)
export const ApplicationNotStartedError = createError(
  `${ERROR_PREFIX}_APPLICATION_NOT_STARTED`,
  "Application with id '%s' is not started"
)
export const ApplicationStartTimeoutError = createError(
  `${ERROR_PREFIX}_APPLICATION_START_TIMEOUT`,
  "Application with id '%s' failed to start in %dms."
)
export const ApplicationDependencyNotFoundError = createError(
  `${ERROR_PREFIX}_APPLICATION_DEPENDENCY_NOT_FOUND`,
  'Application dependency %s not found. Available applications are: %s'
)
export const ApplicationsDependenciesCycleError = createError(
  `${ERROR_PREFIX}_APPLICATIONS_DEPENDENCIES_CYCLE`,
  'Detected a cycle in the applications dependencies: %s'
)
export const FailedToRetrieveOpenAPISchemaError = createError(
  `${ERROR_PREFIX}_FAILED_TO_RETRIEVE_OPENAPI_SCHEMA`,
  'Failed to retrieve OpenAPI schema for application with id "%s": %s'
)
export const FailedToRetrieveGraphQLSchemaError = createError(
  `${ERROR_PREFIX}_FAILED_TO_RETRIEVE_GRAPHQL_SCHEMA`,
  'Failed to retrieve GraphQL schema for application with id "%s": %s'
)
export const FailedToRetrieveMetaError = createError(
  `${ERROR_PREFIX}_FAILED_TO_RETRIEVE_META`,
  'Failed to retrieve metadata for application with id "%s": %s'
)
export const FailedToRetrieveMetricsError = createError(
  `${ERROR_PREFIX}_FAILED_TO_RETRIEVE_METRICS`,
  'Failed to retrieve metrics for application with id "%s": %s'
)
export const FailedToUpdateMetricsConfigError = createError(
  `${ERROR_PREFIX}_FAILED_TO_UPDATE_METRICS_CONFIG`,
  'Failed to update metrics configuration on worker "%s": %s'
)
export const MetricsDisabledError = createError(`${ERROR_PREFIX}_METRICS_DISABLED`, 'Metrics are disabled.', 501)
export const FailedToRetrieveHealthError = createError(
  `${ERROR_PREFIX}_FAILED_TO_RETRIEVE_HEALTH`,
  'Failed to retrieve health for application with id "%s": %s'
)
export const FailedToPerformCustomHealthCheckError = createError(
  `${ERROR_PREFIX}_FAILED_TO_PERFORM_CUSTOM_HEALTH_CHECK`,
  'Failed to perform custom healthcheck for application with id "%s": %s'
)
export const FailedToPerformCustomReadinessCheckError = createError(
  `${ERROR_PREFIX}_FAILED_TO_PERFORM_CUSTOM_READINESS_CHECK`,
  'Failed to perform custom readiness check for application with id "%s": %s'
)
export const ApplicationAlreadyStartedError = createError(
  `${ERROR_PREFIX}_APPLICATION_ALREADY_STARTED`,
  'Application is already started'
)
export const RuntimeNotStartedError = createError(`${ERROR_PREFIX}_NOT_STARTED`, 'Application has not been started')
export class ApplicationShutdownError extends AggregateError {
  constructor (errors) {
    super(errors, 'Application shutdown failed')
    this.code = `${ERROR_PREFIX}_APPLICATION_SHUTDOWN`
  }
}
export const ConfigPathMustBeStringError = createError(
  `${ERROR_PREFIX}_CONFIG_PATH_MUST_BE_STRING`,
  'Config path must be a string'
)
export const NoConfigFileFoundError = createError(
  `${ERROR_PREFIX}_NO_CONFIG_FILE_FOUND`,
  "No config file found for application '%s'"
)
export const ApplicationIdCollisionError = createError(
  `${ERROR_PREFIX}_APPLICATION_ID_COLLISION`,
  'The application id "%s" is used by the autoloaded directory "%s" and by a different application defined in the configuration file via %s. Application ids must be unique.'
)
export const MissingDependencyError = createError(`${ERROR_PREFIX}_MISSING_DEPENDENCY`, 'Missing dependency: "%s"')
export const InvalidApplicationModuleError = createError(
  `${ERROR_PREFIX}_INVALID_APPLICATION_MODULE`,
  'Application module "%s" must export a create function'
)
export const InspectAndInspectBrkError = createError(
  `${ERROR_PREFIX}_INSPECT_AND_INSPECT_BRK`,
  '--inspect and --inspect-brk cannot be used together'
)
export const InspectorPortError = createError(
  `${ERROR_PREFIX}_INSPECTOR_PORT`,
  'Inspector port must be 0 or in range 1024 to 65535'
)
export const InspectorHostError = createError(`${ERROR_PREFIX}_INSPECTOR_HOST`, 'Inspector host cannot be empty')
export const CannotMapSpecifierToAbsolutePathError = createError(
  `${ERROR_PREFIX}_CANNOT_MAP_SPECIFIER_TO_ABSOLUTE_PATH`,
  'Cannot map "%s" to an absolute path'
)
export const NodeInspectorFlagsNotSupportedError = createError(
  `${ERROR_PREFIX}_NODE_INSPECTOR_FLAGS_NOT_SUPPORTED`,
  "The Node.js inspector flags are not supported. Please use 'wattpm start --inspect' instead."
)
export const FailedToUnlinkManagementApiSocket = createError(
  `${ERROR_PREFIX}_FAILED_TO_UNLINK_MANAGEMENT_API_SOCKET`,
  'Failed to unlink management API socket "%s"'
)
export const LogFileNotFound = createError(
  `${ERROR_PREFIX}_LOG_FILE_NOT_FOUND`,
  'Log file with index %s not found',
  404
)
export const WorkerIsRequired = createError(`${ERROR_PREFIX}_REQUIRED_WORKER`, 'The worker parameter is required')
export const InvalidArgumentError = createError(`${ERROR_PREFIX}_INVALID_ARGUMENT`, 'Invalid argument: "%s"')
export const MessagingError = createError(
  `${ERROR_PREFIX}_MESSAGING_ERROR`,
  'Cannot send a message to application "%s": %s'
)

export const CacheNotFoundError = createError(`${ERROR_PREFIX}_CACHE_NOT_FOUND`, 'Cache "%s" not found', 404)
export const DuplicateCacheError = createError(`${ERROR_PREFIX}_DUPLICATE_CACHE`, 'Cache "%s" already exists', 409)
export const ReservedCacheNameError = createError(
  `${ERROR_PREFIX}_RESERVED_CACHE_NAME`,
  'The cache name "default" is reserved for the runtime configuration',
  400
)
export const MissingValkeyAdapterError = createError(
  `${ERROR_PREFIX}_MISSING_VALKEY_ADAPTER`,
  'The Valkey cache adapter requires @platformatic/memoria-valkey. Install it with: npm install @platformatic/memoria-valkey'
)

export const SchedulerJobNotFoundError = createError(
  `${ERROR_PREFIX}_SCHEDULER_JOB_NOT_FOUND`,
  'Scheduler "%s" not found',
  404
)

export const DuplicateSchedulerJobError = createError(
  `${ERROR_PREFIX}_DUPLICATE_SCHEDULER_JOB`,
  'Scheduler "%s" is already registered'
)
export const InvalidSchedulerCronError = createError(
  `${ERROR_PREFIX}_INVALID_SCHEDULER_CRON`,
  'Invalid cron expression "%s" for scheduler "%s"'
)

export const MissingPprofCapture = createError(
  `${ERROR_PREFIX}_MISSING_PPROF_CAPTURE`,
  'Please install @platformatic/wattpm-pprof-capture'
)

export const LastProfileTimeoutError = createError(
  `${ERROR_PREFIX}_LAST_PROFILE_TIMEOUT`,
  'Timed out while retrieving the last profile from the application "%s"'
)

export const FailedToLoadExtensionError = createError(
  `${ERROR_PREFIX}_FAILED_TO_LOAD_EXTENSION`,
  'Failed to load the extension "%s": %s'
)

export const FailedToStartExtensionError = createError(
  `${ERROR_PREFIX}_FAILED_TO_START_EXTENSION`,
  'Failed to start the extension "%s": %s'
)

export const FailedToStopExtensionError = createError(
  `${ERROR_PREFIX}_FAILED_TO_STOP_EXTENSION`,
  'Failed to stop the extension "%s": %s'
)

export const InvalidExtensionError = createError(
  `${ERROR_PREFIX}_INVALID_EXTENSION`,
  'The extension "%s" must export a setup function as its default export or as a named "setup" export'
)

export const InvalidExtensionConfigureError = createError(
  `${ERROR_PREFIX}_INVALID_EXTENSION_CONFIGURE`,
  'The extension "%s" must export configure as a function'
)

export const ReservedITCHandlerNameError = createError(
  `${ERROR_PREFIX}_RESERVED_ITC_HANDLER_NAME`,
  'The ITC command name "%s" is reserved by the runtime'
)

export const DuplicateITCHandlerNameError = createError(
  `${ERROR_PREFIX}_DUPLICATE_ITC_HANDLER_NAME`,
  'The ITC command "%s" has already been registered'
)

export const RuntimeExtensionBuildAlreadyCalledError = createError(
  `${ERROR_PREFIX}_EXTENSION_BUILD_ALREADY_CALLED`,
  'The build function can only be called once by each runtime extension.'
)

export const MetricFamilyCollisionError = createError(
  `${ERROR_PREFIX}_METRIC_FAMILY_COLLISION`,
  'Extension "%s" registered metric family "%s" which collides with %s'
)

export const DuplicateExtensionHealthCheckError = createError(
  `${ERROR_PREFIX}_DUPLICATE_EXTENSION_HEALTH_CHECK`,
  'The extension health %s check "%s" has already been registered by "%s"'
)

export const DuplicateExtensionHealthRouteError = createError(
  `${ERROR_PREFIX}_DUPLICATE_EXTENSION_HEALTH_ROUTE`,
  'The extension "%s" failed to register health route %s %s: %s'
)

export const ExtensionHealthRoutesUnavailableError = createError(
  `${ERROR_PREFIX}_EXTENSION_HEALTH_ROUTES_UNAVAILABLE`,
  'Extensions registered health routes but no health probes server is available'
)

export const FailedToSendHealthSignalsError = createError(
  `${ERROR_PREFIX}_FAILED_TO_SEND_HEALTH_SIGNALS`,
  'Cannot send health signals from application "%s": %s'
)
export const HealthSignalMustBeObjectError = createError(
  `${ERROR_PREFIX}_HEALTH_SIGNAL_MUST_BE_OBJECT`,
  'Health signal must be an object'
)
export const HealthSignalTypeMustBeStringError = createError(
  `${ERROR_PREFIX}_HEALTH_SIGNAL_TYPE_MUST_BE_STRING`,
  'Health signal type must be a string, received "%s"'
)
export const WorkerInterceptorNotReadyError = createError(
  `${ERROR_PREFIX}_WORKER_INTERCEPTOR_NOT_READY`,
  'The "%s" application worker interceptor is not ready'
)
export const WorkerInterceptorJoinTimeoutError = createError(
  `${ERROR_PREFIX}_WORKER_INTERCEPTOR_JOIN_TIMEOUT`,
  'The %s failed to join the mesh network in %dms.'
)
export const MixedServingStateError = createError(
  `${ERROR_PREFIX}_MIXED_SERVING_STATE`,
  'The workers of the application "%s" disagree about how it serves: %s. One application is one thing; workers that disagree about whether it serves HTTP would have the mesh route a share of requests to a worker that destroys them.'
)
