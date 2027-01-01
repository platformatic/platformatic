import { getITC } from '@platformatic/globals'
import { compose } from '@platformatic/graphql-composer'
import { buildSchema } from 'graphql'
import { readFile } from 'node:fs/promises'
import {
  CouldNotReadGraphQLSchemaFileError,
  GraphqlSubscriptionNoTcpUpstreamError,
  InvalidGraphQLSchemaFileError
} from './errors.js'

const placeholderSdl = 'Query { _info: String }'
const placeholderResolvers = { Query: { _info: '@platformatic/gateway' } }

function toGatewayOptions (options, app) {
  return {
    logger: app.log,
    subscriptions: options?.subscriptions,
    defaultArgsAdapter: options?.defaultArgsAdapter,
    addEntitiesResolvers: options?.addEntitiesResolvers,
    entities: options?.entities,
    onSubgraphError: (err, subgraphName) => {
      app.log.error({ err }, 'graphql composer error on subgraph ' + subgraphName)

      if (options?.onSubgraphError) {
        try {
          options.onSubgraphError(err, subgraphName)
        } catch (err) {
          app.log.error({ err }, 'running onSubgraphError')
        }
      }
    }
  }
}

export function createSupergraph ({ sdl = null, resolvers = {}, subscriptionContext } = {}) {
  // in case of temporary failures of subgraphs on watching, the application can restart if no subgraphs are (tempoary) available
  if (!sdl) {
    return {
      sdl: placeholderSdl,
      resolvers: placeholderResolvers
    }
  }
  return { sdl, resolvers, subscriptionContext }
}

export function isSameGraphqlSchema (a, b) {
  // TODO review
  return a?.sdl === b?.sdl
}

function isMeshHost (host) {
  try {
    return new URL(host).hostname.endsWith('.plt.local')
  } catch {
    return false
  }
}

/**
 * The TCP address of a local application of the runtime, as the runtime tells it now, or undefined:
 * workers bind a new ephemeral port on every (re)start, so it is asked each time it is needed.
 * The URL of the runtime's mesh, `http://<id>.plt.local`, is not one a WebSocket can be opened at.
 * @param {Object} application
 * @returns {Promise<string|undefined>}
 */
async function meshApplicationTcpUrl (application) {
  const itc = getITC({ throwOnMissing: false })
  if (!itc) {
    return undefined
  }

  const meta = await itc.send('getApplicationMeta', application.id)
  return (meta.gateway ?? meta.composer)?.url
}

/**
 * The WebSocket URL of the GraphQL endpoint of a subgraph that is reached over the runtime's mesh
 * for queries, at its TCP address
 * @param {Object} application
 * @returns {Promise<string>}
 */
async function meshSubscriptionUrl (application) {
  const url = await meshApplicationTcpUrl(application)
  if (!url) {
    throw new GraphqlSubscriptionNoTcpUpstreamError(application.id)
  }

  const subscriptionUrl = new URL(`${url}${application.graphql.graphqlEndpoint ?? '/graphql'}`)
  subscriptionUrl.protocol = subscriptionUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  return subscriptionUrl.toString()
}

// The name and the host of the subgraph of an application, which the composition and the check of its
// subscriptions share.
function subgraphNameOf (application) {
  return application.graphql.name || application.id || application.origin
}

function subgraphHostOf (application) {
  return application.graphql.host || application.origin
}

export function applicationToSubgraphConfig (application, sdl, { subscriptions = false } = {}) {
  if (!application.graphql) {
    return
  }
  const subgraph = {
    name: subgraphNameOf(application),
    entities: application.graphql.entities,
    server: {
      host: subgraphHostOf(application),
      composeEndpoint: application.graphql.composeEndpoint,
      graphqlEndpoint: application.graphql.graphqlEndpoint
    }
  }
  if (sdl !== undefined) {
    subgraph.sdl = sdl
  }

  // Queries go to an application of the runtime over its mesh, and a WebSocket can not be opened
  // there: the subscriptions of an application are opened at its TCP address, as for each
  // WebSocket proxied to it. An application of another host is subscribed to at that host.
  if (subscriptions && isMeshHost(subgraph.server.host)) {
    subgraph.server.subscriptionUrl = () => meshSubscriptionUrl(application)
  }
  return subgraph
}

// An application whose subscriptions are composed must be reachable over TCP: tell it at boot,
// instead of at the first subscription. Each composition checks it again, the one of a refresh too.
async function assertSubscriptionsReachable (subscriptionSubgraphs, applications) {
  for (const application of applications) {
    if (!subscriptionSubgraphs.has(subgraphNameOf(application)) || !isMeshHost(subgraphHostOf(application))) {
      continue
    }

    if (!(await meshApplicationTcpUrl(application))) {
      throw new GraphqlSubscriptionNoTcpUpstreamError(application.id)
    }
  }
}

// A schema file is read once, on the first composition: the schema of the application is neither fetched
// from the application nor read again when the gateway polls the applications for changes.
const schemaFiles = new WeakMap()

async function readGraphqlSchemaFile (application) {
  const file = application.graphql?.file
  if (!file) {
    return
  }

  if (schemaFiles.has(application)) {
    return schemaFiles.get(application)
  }

  let sdl
  try {
    sdl = await readFile(file, 'utf8')
  } catch (err) {
    throw new CouldNotReadGraphQLSchemaFileError(file, application.id, err.message)
  }

  try {
    buildSchema(sdl)
  } catch (err) {
    throw new InvalidGraphQLSchemaFileError(file, application.id, err.message)
  }

  schemaFiles.set(application, sdl)
  return sdl
}

export async function fetchGraphqlSubgraphs (applications, options, app, composeEndpointMissCache) {
  const subgraphs = []
  for (const application of applications) {
    const subgraph = applicationToSubgraphConfig(application, await readGraphqlSchemaFile(application), {
      subscriptions: options?.subscriptions
    })
    if (subgraph) {
      subgraphs.push(subgraph)
    }
  }

  const gateway = await compose({ ...toGatewayOptions(options, app), subgraphs, composeEndpointMissCache })

  if (options?.subscriptions) {
    await assertSubscriptionsReachable(gateway.subscriptionSubgraphs, applications)
  }

  return createSupergraph({
    logger: app.log,
    sdl: gateway.toSdl(),
    resolvers: gateway.resolvers,
    // gives the headers of the upgrade of a client, as the gateway's hooks left them, to its subscriptions
    subscriptionContext: options?.subscriptions ? (socket, request) => gateway.subscriptionContext(socket, request) : undefined
  })
}
