import path from "node:path";

export function gatewayDataPaths(dataDir: string) {
  return {
    database: path.join(dataDir, "weixin-household-gateway.sqlite"),
    installState: path.join(dataDir, "install-state.env"),
    schema: path.join(dataDir, "schema.sql"),
  };
}
