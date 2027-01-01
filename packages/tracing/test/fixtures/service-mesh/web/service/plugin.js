export default async function (app) {
  app.get('/call', async () => {
    const response = await fetch('http://target.plt.local/target')
    return response.json()
  })
}
