"""Hooks of the documentation site, see properdocs.yml."""


def on_pre_page(page, config, files):
    # The home page is shared without "index.html": this is its only address, in the sitemap too.
    if page.is_homepage:
        page.canonical_url = config.site_url
    return page
