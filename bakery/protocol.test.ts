import assert from "node:assert/strict";
import { hasAssignment } from "./prompt.ts";
import { envelope, parseHeader } from "./protocol.ts";

const id = "abcdef";
const receipt = "0123456789abcdef".repeat(2);
const assigned = (content: string) => hasAssignment(id, [{
	type: "message", id: "entry", parentId: null, timestamp: "", message: { role: "user", content, timestamp: 0 },
}]);
const prompt = envelope(id, "assignment", "Arbitrary prose", receipt);
assert.deepEqual(parseHeader(id, prompt), { kind: "assignment", receipt });
assert.equal(assigned(prompt), true);
assert.equal(assigned(`Bakery #${id}:\nBakery assignment ${id} (depth 1 of 5).`), true);
assert.equal(assigned(envelope(id, "resume", prompt)), false);
assert.equal(parseHeader("bbbbbb", prompt), undefined);
assert.equal(parseHeader(id, `quoted:\n${prompt}`), undefined);
assert.equal(parseHeader(id, prompt.replace(receipt, "short")), undefined);
