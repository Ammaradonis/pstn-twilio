from datetime import date, datetime

from email_finder.android import (FeedPost, Node, caption_text, newest_post, post_date,
                                  post_kind)
from email_finder.posts import date_text, instagram_handle, paragraph_problems

NOW = datetime(2026, 12, 10, 9, 0)


def test_reads_the_date_at_the_end_of_a_post_header():
    header = ("calicombatsystems posted a photo in Cali Combat Systems: JKD, Inosanto "
              "Kali-Silat, Combat Jiu-Jitsu & Krav Maga October 12")
    assert post_date(header, NOW) == date(2026, 10, 12)
    assert post_date("sfkarate posted a photo September 26, 2012", NOW) == date(2012, 9, 26)
    assert post_date("x posted a reel 3 days ago", NOW) == date(2026, 12, 7)
    assert post_date("x posted a photo 2 weeks ago", NOW) == date(2026, 11, 26)
    assert post_date("x posted a photo Yesterday", NOW) == date(2026, 12, 9)
    # Read in early January, "December 30" is last year's.
    assert post_date("x posted a photo December 30", datetime(2027, 1, 2)) == date(2026, 12, 30)
    assert post_date("x posted a photo", NOW) is None


def test_kind_and_caption():
    assert post_kind("x posted a photo October 12") == "photo"
    assert post_kind("x posted a video in Dojo October 12") == "video"
    assert post_kind("x shared something October 12") == "post"
    assert caption_text("calicombatsystems Good evening, CCS Martial Arts fam! ..… more",
                        "calicombatsystems") == "Good evening, CCS Martial Arts fam!"
    assert caption_text("dojo Belt test tonight", "dojo") == "Belt test tonight"


def test_picks_the_newest_post_with_words_over_a_pinned_old_one():
    pinned = FeedPost("a", "photo", date(2024, 1, 5), "Welcome to our dojo, families!")
    bare = FeedPost("b", "photo", date(2026, 12, 1), "")
    recent = FeedPost("c", "photo", date(2026, 11, 20), "Kids class earned yellow belts tonight")
    assert newest_post([pinned, bare, recent]) is recent
    assert newest_post([bare]) is bare
    assert newest_post([]) is None


def test_date_text_matches_the_api():
    assert date_text(date(2026, 10, 12), date(2026, 12, 10)) == "October 12"
    assert date_text(date(2024, 3, 2), date(2026, 12, 10)) == "March 2, 2024"


def test_paragraph_checks():
    good = ("Saw your Instagram post from October 12 while I was scrolling through martial arts "
            "pages way past my bedtime. Good evening, CCS Martial Arts fam made me grin, because "
            "it reads like a family dinner invite, not a gym update.")
    assert paragraph_problems(good, "October 12") == []
    assert paragraph_problems(good.replace("October 12", "Oct 12"), "October 12")
    assert paragraph_problems(good + " Our AI agent would love it.", "October 12")
    assert paragraph_problems(good + " — truly", "October 12")
    assert paragraph_problems(good.replace("Instagram", "Insta"), "October 12")
    assert paragraph_problems(good, "October 12", "Facebook")


def test_instagram_handle_from_links():
    assert instagram_handle("https://www.instagram.com/Cali.Combat/?hl=en") == "cali.combat"
    assert instagram_handle('<a href="https://instagram.com/p/abc">') is None
    assert instagram_handle("no links") is None
    assert Node  # the driver's node type stays importable for the phone tests


def test_facebook_dates_and_page_header():
    from email_finder.android import fb_page_name, fb_post_date
    from email_finder.posts import facebook_url

    meta = "Pinned postPinned•Aug 19, 2022•Shared with: Public"
    assert fb_post_date(meta, NOW) == date(2022, 8, 19)
    assert fb_post_date("14h•Shared with: Public", NOW) == date(2026, 12, 9)
    assert fb_post_date("Arielle•2d•Shared with: Public group", NOW) == date(2026, 12, 8)
    assert fb_post_date("Nov 28•Shared with: Public", NOW) == date(2026, 11, 28)
    assert fb_post_date("Yesterday at 5:02 PM•Shared with: Public", NOW) == date(2026, 12, 9)
    assert fb_post_date("1y•Shared with: Public", NOW) is None

    def node(label, top, clickable=True):
        return Node(label, "", "", "com.facebook.katana", clickable, (0, top), (21, top, 699, top + 40))

    header = [node("Cover photo", 0, False), node("Paragould ATA", 557),
              node("1.5 thousand followers", 599), node("Follow", 790)]
    assert fb_page_name(header) == "Paragould ATA"
    assert fb_page_name([node("Allison Julie•4h•Shared with: Public group", 100)]) is None

    assert facebook_url('href="https://www.facebook.com/ParagouldATA/"') == \
        "https://www.facebook.com/paragouldata"
    assert facebook_url("https://www.facebook.com/sharer.php?u=x") is None
    assert facebook_url("https://facebook.com/profile.php?id=1200637") == \
        "https://www.facebook.com/profile.php?id=1200637"
