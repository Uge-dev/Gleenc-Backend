export function isPaystackAuthorizationUrl(raw) {
  try {
    const url=new URL(raw);
    return url.origin==="https://checkout.paystack.com" &&
      !url.username && !url.password && !url.hash && url.pathname.length>1;
  } catch {return false;}
}
