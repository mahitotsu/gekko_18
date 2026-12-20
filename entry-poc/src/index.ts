import { readFileSync } from "node:fs";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { serve } from "@hono/node-server";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { createApp, scopeOf } from "./app.ts";
import type { EnvState } from "./mcp.ts";

const { USER_POOL_ID, LAUNCH_FUNCTION, AWS_REGION, AWS_LAMBDA_HTTP_ENDPOINT } = process.env;
if (!USER_POOL_ID || !LAUNCH_FUNCTION || !AWS_LAMBDA_HTTP_ENDPOINT) throw new Error("環境変数が足りない");

// 署名、iss、期限、token_use、scope を調べる。CIMD では client_id の形が決まっていないので見ない。
// この scope を得られるアプリクライアントは 1 つだけなので、scope で足りる。
const verifier = CognitoJwtVerifier.create({ userPoolId: USER_POOL_ID, tokenUse: "access", clientId: null });
const lambda = new LambdaClient();
const app = createApp({
  issuer: `https://cognito-idp.${AWS_REGION}.amazonaws.com/${USER_POOL_ID}`,
  html: readFileSync(new URL("./view.html", import.meta.url), "utf8"),
  verify: async (token, resource) => {
    const p = await verifier.verify(token, { clientId: null, scope: scopeOf(resource) });
    console.log(JSON.stringify({ msg: "token accepted", sub: p.sub, client_id: p.client_id, aud: p.aud }));
    return { sub: p.sub, name: p.username };
  },
  launcher: async (action, sub) => {
    const r = await lambda.send(new InvokeCommand({ FunctionName: LAUNCH_FUNCTION, Payload: JSON.stringify({ action, sub }) }));
    if (r.FunctionError || !r.Payload) throw new Error("起動の Lambda が失敗した");
    return JSON.parse(Buffer.from(r.Payload).toString()) as EnvState;
  },
});
const [hostname, port] = AWS_LAMBDA_HTTP_ENDPOINT.split(":");
serve({ fetch: app.fetch, hostname, port: Number(port) });
