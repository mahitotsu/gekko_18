export default defineEventHandler(async (event) => {
  requireOwnOrigin(event)
  return { stopped: (await stopEnv(cloud(), await requireUser(event))).length }
})
