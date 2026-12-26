export default defineEventHandler(async (event) => {
  await (await userSession(event)).clear()
  return sendRedirect(event, await signoutUrl())
})
