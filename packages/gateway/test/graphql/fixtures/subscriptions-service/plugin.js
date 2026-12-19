import mercurius from 'mercurius'

export default async function (app) {
  await app.register(mercurius, {
    schema: `
      type Query {
        ping: String
      }

      type Subscription {
        counter: Int
      }
    `,
    resolvers: {
      Query: {
        ping: () => 'pong'
      },
      Subscription: {
        counter: {
          subscribe: async function * () {
            yield { counter: 1 }
            yield { counter: 2 }
          }
        }
      }
    },
    subscription: true
  })

  app.get('/.well-known/graphql-composition', async (request, reply) => {
    return reply.graphql((await import('graphql')).getIntrospectionQuery())
  })
}
