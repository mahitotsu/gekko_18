export default defineEventHandler(async (event) => {
  const { url, ...saved } = await startSignin()
  await (await signinSession(event)).update(saved)
  return sendRedirect(event, url)
})
