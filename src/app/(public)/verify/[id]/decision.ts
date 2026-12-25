import "server-only";
import { cache } from "react";
import { decisionPage } from "@/services/decision-page";

/** One read per request, shared by the metadata and the page. */
export const decisionFor = cache((id: string) => decisionPage(id));
