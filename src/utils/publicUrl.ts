/** Not an address of this machine or of a private network. Web sites have a name: IP addresses are all refused. */
export function isPublicUrl(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname.includes('.') && !/^[\d.]+$/.test(hostname) && !/\.(local|localhost|internal|lan|home|corp|intranet)\.?$/.test(hostname);
}
