import { ExternalLink, Megaphone } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";

export interface AdReferralView {
  sourceType: "ad" | "post";
  sourceUrl: string | null;
  title: string | null;
  body: string | null;
  thumbnailUrl: string | null;
}

/**
 * The Click-to-WhatsApp ad or post a contact came from, drawn at the top of the message bubble the
 * way Chatwoot draws it: a label, the thumbnail, the headline and the text, and a link to the ad when
 * it has one. The server already dropped a link that is not http(s) and a thumbnail hosted outside
 * Meta's CDNs, which the page's CSP would refuse.
 */
export function AdReferralCard({ referral }: { referral: AdReferralView }) {
  const { t } = useTranslation();
  const [imageFailed, setImageFailed] = useState(false);
  const post = referral.sourceType === "post";
  const label = post
    ? t("conversations.adReferral.postLabel", "Post")
    : t("conversations.adReferral.adLabel", "Ad");
  const linkLabel = post
    ? t("conversations.adReferral.viewPost", "View post")
    : t("conversations.adReferral.viewAd", "View ad");

  const content = (
    <>
      <span className="text-text-muted flex items-center gap-1 text-xs">
        <Megaphone className="size-3" aria-hidden="true" />
        <span>{label}</span>
      </span>
      {referral.thumbnailUrl && !imageFailed && (
        <img
          src={referral.thumbnailUrl}
          alt={referral.title ?? ""}
          referrerPolicy="no-referrer"
          className="max-h-44 w-full rounded object-cover"
          onError={() => setImageFailed(true)}
        />
      )}
      {(referral.title || referral.body) && (
        <span className="flex min-w-0 flex-col">
          {referral.title && (
            <span className="line-clamp-2 text-sm font-medium">
              {referral.title}
            </span>
          )}
          {referral.body && (
            <span className="text-text-muted line-clamp-2 text-xs">
              {referral.body}
            </span>
          )}
        </span>
      )}
      {referral.sourceUrl && (
        <span className="flex items-center gap-1 text-xs font-medium">
          <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
          <span>{linkLabel}</span>
        </span>
      )}
    </>
  );

  const className =
    "-mx-1 mb-2 flex flex-col gap-2 overflow-hidden rounded-lg bg-bg-secondary p-2";

  if (referral.sourceUrl) {
    return (
      <a
        href={referral.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="ad-referral-card"
        className={cn(className, "hover:bg-bg-hover no-underline")}
      >
        {content}
      </a>
    );
  }
  return (
    <div data-testid="ad-referral-card" className={className}>
      {content}
    </div>
  );
}
