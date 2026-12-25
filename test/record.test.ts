import { describe, expect, it } from "vitest";
import { mergeRecord, productImageMessage, recommendPatch, refetchImagePatch, saveBeanPatch } from "../server/control/index.js";

describe("shared record merges", () => {
  it("mergeRecord changes only the patch's fields and ignores undefined", () => {
    const fresh = { bestShotId: "s1", recipe: { dose: 18 }, finished: false };
    expect(mergeRecord(fresh, { finished: true, recipe: undefined })).toEqual({ bestShotId: "s1", recipe: { dose: 18 }, finished: true });
    expect(mergeRecord(null, { a: 1 })).toEqual({ a: 1 });
  });

  it("recommendPatch writes recipe and source; info only if the record has none; the bag only if the record still names the one it started from", () => {
    const info = { name: { value: "Ona" } };
    const same = recommendPatch({ info, batchId: "b1", bestShotId: "s1" }, { recipe: { p: 1 }, source: "rules", info, batchId: "b1" }, { info, batchId: "b1" });
    expect(Object.keys(same).sort()).toEqual(["recipe", "recipeSource"]);
    // info edited elsewhere while this call ran: not written back
    const edited = recommendPatch({ info: { name: { value: "Edited" } }, batchId: "b1" }, { recipe: null, source: "none", info, batchId: "b1" }, { info, batchId: "b1" });
    expect(edited).not.toHaveProperty("info");
    // the bag is switched by this call
    expect(recommendPatch({ info, batchId: "b0" }, { recipe: null, source: "x", info, batchId: "b1" }, { info, batchId: "b0" })).toMatchObject({ batchId: "b1" });
    // the bag was changed elsewhere meanwhile: left alone
    expect(recommendPatch({ info, batchId: "b9" }, { recipe: null, source: "x", info, batchId: "b1" }, { info, batchId: "b0" })).not.toHaveProperty("batchId");
    expect(Object.keys(recommendPatch(null, { recipe: null, source: "rules", info, batchId: null })).sort()).toEqual(["info", "recipe", "recipeSource"]);
  });

  it("recommendPatch merged into a fresh record keeps a pin made elsewhere", () => {
    const info = { name: { value: "Ona" } };
    const fresh = { info, batchId: "b1", bestShotId: "pinned" };
    const merged = mergeRecord(fresh, recommendPatch(fresh, { recipe: { p: 1 }, source: "ai", info, batchId: "b1" }));
    expect(merged.bestShotId).toBe("pinned");
    expect(merged.recipe).toEqual({ p: 1 });
  });

  const add = { info: { n: 1 }, photo: null, productImage: null, art: null, batchId: "b2", now: "2026-11-10T00:00:00Z" };
  it("saveBeanPatch for a known coffee keeps its recipe, pin, photos and first-added time", () => {
    const fresh = { recipe: { p: 1 }, recipeSource: "ai", bestShotId: "pin", photo: "data:x", productImage: "/img", art: "product", addedAt: "2026-01-01", finished: true, batchId: "b1" };
    const out = mergeRecord(fresh, saveBeanPatch(fresh, add));
    expect(out).toMatchObject({ ...fresh, info: add.info, finished: false, batchId: "b2" });
  });
  it("saveBeanPatch for a new coffee starts with empty fields and a default art", () => {
    expect(mergeRecord(null, saveBeanPatch(null, add))).toEqual({
      info: add.info, finished: false, batchId: "b2", recipe: null, recipeSource: null, bestShotId: null, addedAt: add.now, photo: null, productImage: null, art: "photo",
    });
    expect(saveBeanPatch(null, { ...add, productImage: "/p" }).art).toBe("product");
  });
  it("saveBeanPatch takes a new photo and art when given, else keeps the record's", () => {
    const fresh = { photo: "old", art: "photo" };
    expect(saveBeanPatch(fresh, { ...add, photo: "new", art: "product" })).toMatchObject({ photo: "new", art: "product" });
    expect(saveBeanPatch(fresh, add).photo).toBeUndefined();
  });
  it("saveBeanPatch keeps both pictures and respects the selected art", () => {
    expect(saveBeanPatch(null, { ...add, photo: "data:bag", productImage: "/api/images/x", art: "photo" })).toMatchObject({ photo: "data:bag", productImage: "/api/images/x", art: "photo" });
    const fresh = { photo: "old", art: "photo", productImage: "/old" };
    expect(saveBeanPatch(fresh, { ...add, photo: "new" })).toMatchObject({ photo: "new", art: "photo" });
  });
  it("saveBeanPatch keeps the bag photo when there is no manufacturer photo", () => {
    expect(saveBeanPatch(null, { ...add, photo: "data:bag", art: "photo" })).toMatchObject({ photo: "data:bag", art: "photo" });
    expect(saveBeanPatch(null, { ...add, photo: "data:bag" })).toMatchObject({ photo: "data:bag", art: "photo", productImage: null });
  });
});

describe("refetchImagePatch", () => {
  const productUrl = "https://shop.coffee/coffee";
  const image = { imageUrl: "https://shop.coffee/packshot.png", path: "/api/images/current.png" };
  const fresh = { info: { productUrl, imageUrl: null, name: "Coffee" }, art: "photo", photo: "data:bag", bestShotId: "pin" };

  it("selects the cached image while keeping the camera photo and unrelated fields", () => {
    const patch = refetchImagePatch(fresh, productUrl, image);
    expect(patch).toEqual({ info: { ...fresh.info, imageUrl: image.imageUrl }, productImage: image.path, art: "product" });
    expect(mergeRecord(fresh, patch!)).toMatchObject({ photo: "data:bag", bestShotId: "pin" });
  });

  it("does not rewrite an identical result or apply an image to a changed product URL", () => {
    const updated = mergeRecord(fresh, refetchImagePatch(fresh, productUrl, image)!);
    expect(refetchImagePatch(updated, productUrl, image)).toBeNull();
    expect(refetchImagePatch(fresh, "https://shop.coffee/old", image)).toBeNull();
    expect(refetchImagePatch(null, productUrl, image)).toBeNull();
  });
});

describe("product image messages", () => {
  it("distinguishes success, blocked or failed fetches, and pages without an image", () => {
    expect(productImageMessage("found", true)).toBe("Roaster's photo found.");
    expect(productImageMessage("failed", true)).toBe("Couldn't load the roaster's photo. Your photo will be used.");
    expect(productImageMessage("refused", true)).toBe("The roaster's shop refused Crema's request for the photo. Your photo will be used.");
    expect(productImageMessage("missing", true)).toBe("No product photo found on the roaster's page. Your photo will be used.");
    expect(productImageMessage("unchecked")).toBe("");
  });
});
