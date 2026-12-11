---
title: WordPress
slug: wordpress
description: Publish straight to a WordPress site with an application password. No code needed.
---

# WordPress

FameSurge publishes to WordPress through WordPress's own REST API, using an **application password**. You don't need a plugin.

## Connect

1. In WordPress, open **Users → Profile** for an Author, Editor or Administrator account.
2. Under **Application Passwords**, type `FameSurge` and click **Add New Application Password**. Copy the password it shows.
3. In FameSurge, open **the site → Publishing → Connect WordPress**, enter the site address, the username and the application password, and click **Connect**. FameSurge checks the account can publish before saving.

The password is stored encrypted and never shown again. To disconnect, remove the destination in FameSurge, and revoke the application password in WordPress.

## What happens

| In FameSurge | In WordPress |
| --- | --- |
| Publish | Creates a published post with the title, slug, content and excerpt (the meta description). Uploads the featured image with its alt text. Finds or creates the categories and tags |
| Update live article | Updates the same post |
| Unpublish | Sets the post back to draft |
| Delete a live article | Deletes the post permanently |

The post's WordPress address becomes its live URL in FameSurge. Images inside the article stay hosted by FameSurge.

## If it doesn't connect

- **"refused the username or application password"**: use the WordPress username, not the email address, and paste the application password, not the account's normal password.
- **"REST API isn't available"**: a security plugin or host may block `/wp-json/`. Allow it, at least for authenticated requests.
- **"can't publish posts"**: the account is a Contributor or Subscriber. Use an Author or higher.
