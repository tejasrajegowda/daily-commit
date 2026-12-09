use drive_sync::routes::{APPDATA, DRIVE_HOST, HOSTS, LIST_FIELDS, OAUTH_HOST, ROUTES, Request, encode, route};

fn list() -> Request {
    Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS)])
}

/// One request per row, as the calls build them.
fn every_row() -> Vec<Request> {
    vec![
        list(),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS), ("pageToken", "p2")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/generateIds", &[("count", "3"), ("space", APPDATA), ("type", "files")]),
        Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files", &[("uploadType", "multipart"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "PATCH", "/upload/drive/v3/files/abc_DEF-123", &[("uploadType", "media"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/abc_DEF-123", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "DELETE", "/drive/v3/files/abc_DEF-123", &[]),
        Request::new(OAUTH_HOST, "POST", "/token", &[]),
    ]
}

#[test]
fn every_row_is_on_one_of_the_two_hosts_and_every_built_request_matches_a_row() {
    for r in ROUTES {
        assert!(HOSTS.contains(&r.host), "{} is not an allowed host", r.host);
    }
    for r in every_row() {
        assert!(route(&r).is_some(), "{} {} should match", r.method, r.path);
        let u = url::Url::parse(&r.url()).unwrap();
        assert_eq!(u.scheme(), "https");
        assert!(HOSTS.contains(&u.host_str().unwrap()));
        assert_eq!(u.port(), None);
    }
}

#[test]
fn there_is_no_route_to_revoke_or_anywhere_else_at_googles_oauth_host() {
    assert!(ROUTES.iter().all(|r| !r.path.contains("revoke")));
    for path in ["/revoke", "/o/oauth2/revoke", "/tokeninfo", "/token/revoke", "/v1/userinfo"] {
        for method in ["GET", "POST"] {
            assert!(route(&Request::new(OAUTH_HOST, method, path, &[])).is_none(), "{method} {path}");
            assert!(route(&Request::new(DRIVE_HOST, method, path, &[])).is_none(), "{method} {path}");
        }
    }
    assert!(route(&Request::new(OAUTH_HOST, "POST", "/revoke", &[("token", "x")])).is_none());
}

#[test]
fn a_near_miss_of_each_row_is_refused() {
    let misses: Vec<Request> = vec![
        // the list: a wrong method, a wrong fixed value, a key left out, an unknown key, a key twice, a trailing slash
        Request::new(DRIVE_HOST, "POST", "/drive/v3/files", &[("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS)]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", "drive"), ("pageSize", "1000"), ("fields", LIST_FIELDS)]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", APPDATA), ("fields", LIST_FIELDS)]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS), ("q", "x")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", APPDATA), ("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS)]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/", &[("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS)]),
        // generateIds: count left out, another space
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/generateIds", &[("space", APPDATA), ("type", "files")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/generateIds", &[("count", "3"), ("space", "drive"), ("type", "files")]),
        // create: resumable, a file id in the path
        Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files", &[("uploadType", "resumable"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files/abc", &[("uploadType", "multipart"), ("fields", "id")]),
        // update: as a POST, without /upload, a bad id, two segments for one id
        Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files/abc", &[("uploadType", "media"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "PATCH", "/drive/v3/files/abc", &[("uploadType", "media"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "PATCH", "/upload/drive/v3/files/a.b", &[("uploadType", "media"), ("fields", "id")]),
        Request::new(DRIVE_HOST, "PATCH", "/upload/drive/v3/files/a/b", &[("uploadType", "media"), ("fields", "id")]),
        // read: no alt, the metadata of another space, an escape, a dot segment
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/abc", &[]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/abc", &[("alt", "json")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/a%2Fb", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/../about", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/./files/abc", &[("alt", "media")]),
        // delete: to the trash's own route, with a query
        Request::new(DRIVE_HOST, "DELETE", "/drive/v3/files/trash", &[("x", "1")]),
        Request::new(DRIVE_HOST, "DELETE", "/drive/v3/files/abc", &[("supportsAllDrives", "true")]),
        // token: another method, a query, the Drive host
        Request::new(OAUTH_HOST, "GET", "/token", &[]),
        Request::new(OAUTH_HOST, "POST", "/token", &[("x", "1")]),
        Request::new(DRIVE_HOST, "POST", "/token", &[]),
        // a Drive row on the OAuth host, another host, an empty id, a method nobody uses
        Request::new(OAUTH_HOST, "GET", "/drive/v3/files/abc", &[("alt", "media")]),
        Request::new("googleapis.com", "GET", "/drive/v3/files/abc", &[("alt", "media")]),
        Request::new("www.googleapis.com.example.com", "GET", "/drive/v3/files/abc", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files//", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "PUT", "/drive/v3/files/abc", &[]),
        Request::new(DRIVE_HOST, "GET", "drive/v3/files/abc", &[("alt", "media")]),
        Request::new(DRIVE_HOST, "GET", "/drive/v3/files/abc?alt=media", &[]),
    ];
    for r in misses {
        assert!(route(&r).is_none(), "{} {} {} {:?} should be refused", r.host, r.method, r.path, r.query);
    }
    let long = "a".repeat(201);
    assert!(route(&Request::new(DRIVE_HOST, "DELETE", format!("/drive/v3/files/{long}"), &[])).is_none());
    assert!(route(&Request::new(DRIVE_HOST, "DELETE", format!("/drive/v3/files/{}", &long[..200]), &[])).is_some());
}

#[test]
fn the_phones_method_override_and_a_host_header_are_never_accepted() {
    let update = Request::new(DRIVE_HOST, "PATCH", "/upload/drive/v3/files/abc", &[("uploadType", "media"), ("fields", "id")]);
    assert!(route(&update.clone().header("Content-Type", "application/octet-stream")).is_some());
    assert!(route(&update.clone().header("X-HTTP-Method-Override", "PATCH")).is_none());
    let post = Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files/abc", &[("uploadType", "media"), ("fields", "id")]);
    assert!(route(&post.header("x-http-method-override", "PATCH")).is_none());
    assert!(route(&list().header("Host", "example.com")).is_none());
}

#[test]
fn query_values_are_percent_encoded_as_on_the_phone() {
    assert_eq!(encode("nextPageToken,files(id,name,size)"), "nextPageToken%2Cfiles%28id%2Cname%2Csize%29");
    assert_eq!(encode("a-b.c_d~e"), "a-b.c_d~e");
    assert_eq!(encode("é /"), "%C3%A9%20%2F");
    assert_eq!(
        list().url(),
        "https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken%2Cfiles%28id%2Cname%2Csize%29"
    );
}
