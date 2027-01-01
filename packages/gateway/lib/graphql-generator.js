import fp from 'fastify-plugin'
import mercurius from 'mercurius'
import { fetchGraphqlSubgraphs } from './graphql-fetch.js'

async function graphqlGeneratorPlugin (app, opts) {
  if (!opts.applications.some(s => s.graphql)) {
    return
  }

  const applications = []

  for (const application of opts.applications) {
    if (!application.graphql) {
      continue
    }
    applications.push(application)
  }

  const graphqlConfig = {
    graphiql: opts.graphql?.graphiql
  }
  if (applications.length > 0) {
    const graphqlSupergraph = await fetchGraphqlSubgraphs(applications, opts.graphql, app)
    graphqlConfig.schema = graphqlSupergraph.sdl
    graphqlConfig.resolvers = graphqlSupergraph.resolvers
    // A subscription is opened to the application with the headers of the client's upgrade request as the
    // gateway's hooks left them, and never with what the client sends in the payload of `connection_init`,
    // which Mercurius adds to the headers of the request. The context is the gateway's own, asked of the
    // supergraph it serves when the client connects, so that every connection has one: of a supergraph
    // composed of no application, as at a start when none answered, no header of the client is sent.
    graphqlConfig.subscription = opts.graphql?.subscriptions
      ? { context: (socket, request) => app.graphqlSupergraph?.subscriptionContext?.(socket, request) ?? { subscriptionHeaders: {} } }
      : false
    app.graphqlSupergraph = graphqlSupergraph
  }

  await app.register(mercurius, graphqlConfig)
}

export const graphqlGenerator = fp(graphqlGeneratorPlugin)
