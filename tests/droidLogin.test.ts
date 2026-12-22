import { describe, expect, it } from "vitest";
import { readDroidScreen } from "../src/factory/droidLogin";

describe("Droid sign-in screen", () => {
  it("reads the device link and code", () => {
    const screen = "WelcometoFactoryCLIIfthelinkdoesnotopenautomatically,pleasevisithttps://auth.factory.ai/device?user_code=XVCT-KDXPandentercodeXVCT-KDXPtocompleteauthentication.Waitingforauthenticationtocomplete...";
    expect(readDroidScreen(screen)).toEqual({ kind: "waiting", code: "XVCT-KDXP", url: "https://auth.factory.ai/device?user_code=XVCT-KDXP" });
  });
  it("sees the sign-in go through when Droid asks to trust the folder", () => {
    expect(readDroidScreen("…user_code=XVCT-KDXP…Waiting…╰──╯>1.Trustthisfolder2.ExitwithouttrustingEntertoconfirm·Esctoexit")).toEqual({ kind: "signed-in" });
  });
  it("reports an expired or refused code", () => {
    expect(readDroidScreen("…Authenticationfailed:Authorizationfailedorexpired>PressEntertotryagain")?.kind).toBe("failed");
  });
  it("waits on the first screen", () => {
    expect(readDroidScreen("Checkingauthentication...WelcometoFactoryCLI>LoginSignintoaFactoryCustomDeploymentExit")).toBeNull();
  });
});
