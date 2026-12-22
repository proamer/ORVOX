import { orvox, t, type Infer } from "@orvox/core";

const User = t.object({
  nickname: t.nullable(t.string()),
  role: t.default(t.enum(["user", "admin"]), "user"),
  tags: t.default(t.array(t.string()), []),
  email: t.optional(t.string({ format: "email", pattern: /@oga/ })),
});
type User = Infer<typeof User>;

// A default is filled in before the handler runs, so the property is just there.
const user: User = { nickname: null, role: "admin", tags: [] };
void user;
// @ts-expect-error nullable is not optional
const missing: User = { role: "admin", tags: [] };
void missing;
// @ts-expect-error a default has to be a value of the schema
t.default(t.int(), "1");
// @ts-expect-error
t.string({ format: "phone" });
// @ts-expect-error a pattern belongs to a string
t.int({ pattern: /1/ });

const app = orvox();
app.post("/users", {
  body: User,
  handler: ({ body }) => {
    const nickname: string | null = body.nickname;
    const role: "user" | "admin" = body.role;
    const tags: string[] = body.tags;
    return { nickname, role, tags };
  },
});
app.get("/users", {
  query: t.object({ id: t.default(t.array(t.int()), []) }),
  handler: ({ query }) => {
    const id: number[] = query.id;
    return id;
  },
});
export default app;
