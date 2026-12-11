import { redirect } from "next/navigation";
import { profileTabPath } from "@/domain/profile";

/** The submissions list lives in the profile hub now; old links and bookmarks land on its tab. */
export default function MySubmissionsPage(): never {
  redirect(profileTabPath("submissions"));
}
