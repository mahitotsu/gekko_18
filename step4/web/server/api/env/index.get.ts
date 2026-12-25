export default defineEventHandler(async (event) => {
  const user = await requireUser(event)
  const [vm, consentUrl] = await Promise.all([
    vmState(cloud(), user),
    // GitHub の承認は Consent portal が受ける。使わない構成ではパラメーターがない
    param(`${config().paramPrefix}/_landing/consent-url`),
  ])
  return { user, vm, consentUrl: consentUrl ?? null }
})
