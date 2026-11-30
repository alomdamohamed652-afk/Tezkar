import {test} from "node:test";
import assert from "node:assert/strict";
import {isReadOnlyReviewer,readOnlyRequestAllowed} from "../src/modules/auth/read-only-policy.js";
test("reserved reviewer roles deny writes even with extra roles",()=>{
 assert.ok(isReadOnlyReviewer(["instinct_viewer"]));assert.ok(isReadOnlyReviewer(["manager","instinct_viewer"]));
 assert.equal(isReadOnlyReviewer(["manager"]),false);
});
test("only reads and logout remain allowed",()=>{
 for(const method of ["GET","HEAD","OPTIONS"])assert.ok(readOnlyRequestAllowed(method,"/api/production"));
 for(const method of ["POST","PUT","PATCH","DELETE"]){
  for(const path of ["/api/production","/api/production/bonus-rules","/api/account/contact","/api/account/preferences/production","/api/users","/api/notifications/read-all"]){
   assert.equal(readOnlyRequestAllowed(method,path),false,method+" "+path);
  }
 }
 assert.ok(readOnlyRequestAllowed("POST","/api/auth/logout?next=1"));
 assert.ok(readOnlyRequestAllowed("POST","/api/auth/logout-all"));
 assert.equal(readOnlyRequestAllowed("POST","/api/account/change-password"),false);
});
