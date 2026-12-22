import { derive, guard, orvox } from "@orvox/core";

const app = orvox();

// What the middleware derived is what the socket carries.
app.ws("/room", {
  use: [
    guard(({ headers }) => headers.authorization ? undefined : new Response("no", { status: 401 })),
    derive(({ headers }) => ({ user: headers["x-user"] ?? "anonymous" })),
  ],
  open: socket => {
    const user: string = socket.data.user;
    // @ts-expect-error nothing derived this
    socket.data.role;
    return socket.send(user);
  },
  message: (socket, message) => socket.send(`${socket.data.user}: ${message}`),
});

app.group("/v1", { use: derive(() => ({ tenant: "oga" })) }, v1 => {
  v1.ws("/feed", {
    message: socket => {
      const tenant: string = socket.data.tenant;
      return socket.send(tenant);
    },
  });
});

app.ws("/plain", {
  message: socket => {
    // @ts-expect-error no middleware, so there is nothing on it
    socket.data.user;
  },
});

export default app;
