#import "TencentNativeMap.h"
#import <QMapKit/QMapKit.h>

@interface GuidanceAnnotation : QPointAnnotation
@property (nonatomic, copy, nullable) NSString *pointID;
@property (nonatomic, copy, nullable) NSString *symbol;
@end
@implementation GuidanceAnnotation
@end

@interface TencentNativeMap () <QMapViewDelegate>
@property (nonatomic, strong) QMapView *map;
@property (nonatomic, strong) UILongPressGestureRecognizer *pickGesture;
@property (nonatomic, copy) NSArray<NSDictionary *> *routePathData;
@property (nonatomic, copy) NSArray<QPointAnnotation *> *endpointAnnotations;
@property (nonatomic, copy) NSArray<NSArray<NSDictionary *> *> *fenceData;
@property (nonatomic, strong) QPolyline *routeLine;
@property (nonatomic, copy) NSArray<UIColor *> *routeTrafficColors;
@property (nonatomic, copy) NSArray<GuidanceAnnotation *> *guidanceAnnotations;
@property (nonatomic, copy) NSArray<GuidanceAnnotation *> *cameraAnnotations;
@property (nonatomic, strong) NSArray<QPolyline *> *fenceLines;
@property (nonatomic, strong) QPointAnnotation *vehicle;
@property (nonatomic) BOOL followRequested;
@property (nonatomic) BOOL userPanned;
@property (nonatomic) BOOL headingUp;
@property (nonatomic) BOOL needsRouteFit;
@property (nonatomic) BOOL cameraInsetsChanged;
@property (nonatomic) CGSize lastViewportSize;
@property (nonatomic) BOOL reportedReady;
@property (nonatomic) double heading;
@property (nonatomic) CLLocationCoordinate2D lastFollowCenter;
@property (nonatomic) BOOL hasFollowCenter;
@property (nonatomic) double followHeading;
@property (nonatomic) BOOL hasFollowHeading;
@end

@implementation TencentNativeMap

+ (void)revokeConsent {
    [[QMapServices sharedServices] setPrivacyAgreement:NO];
}

- (void)configure:(NSString *)key {
    if (key.length == 0 || [key hasPrefix:@"$("]) {
        if (self.onFailure) self.onFailure(@"缺少腾讯地图 iOS Key，请在设置中填写。");
        return;
    }
    self.reportedReady = NO;
    QMapServices *services = [QMapServices sharedServices];
    [services setPrivacyAgreement:YES];
    services.APIKey = key;
    self.map = [[QMapView alloc] initWithFrame:self.bounds];
    self.map.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.map.delegate = self;
    self.map.centerCoordinate = CLLocationCoordinate2DMake(40.06, 116.31);
    self.map.zoomLevel = 12;
    self.map.showsScale = YES;
    self.map.rotateEnabled = NO;
    self.map.alwaysTriggerDidTapCoordinateEnabled = YES;
    [self addSubview:self.map];
    UILongPressGestureRecognizer *pick = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(pickLocation:)];
    self.pickGesture = pick;
    pick.enabled = self.onPick != nil;
    [self.map addGestureRecognizer:pick];
}

- (void)setOnPick:(void (^)(CLLocationCoordinate2D))onPick {
    _onPick = [onPick copy];
    self.pickGesture.enabled = onPick != nil;
}

- (void)pickLocation:(UILongPressGestureRecognizer *)gesture {
    if (gesture.state != UIGestureRecognizerStateBegan || !self.onPick) return;
    CLLocationCoordinate2D point = [self.map convertPoint:[gesture locationInView:self.map] toCoordinateFromView:self.map];
    if (CLLocationCoordinate2DIsValid(point)) self.onPick(point);
}

- (CLLocationCoordinate2D)coordinate:(NSDictionary *)value {
    return CLLocationCoordinate2DMake([value[@"latitude"] doubleValue], [value[@"longitude"] doubleValue]);
}

- (NSArray<GuidanceAnnotation *> *)annotationsForMarkers:(NSArray<NSDictionary *> *)markers {
    NSMutableArray<GuidanceAnnotation *> *annotations = [NSMutableArray arrayWithCapacity:markers.count];
    for (NSDictionary *marker in markers) {
        GuidanceAnnotation *annotation = [GuidanceAnnotation new];
        annotation.coordinate = [self coordinate:marker];
        annotation.title = marker[@"title"];
        annotation.symbol = marker[@"symbol"];
        annotation.pointID = marker[@"pointID"];
        [annotations addObject:annotation];
    }
    return annotations;
}

- (void)displayGuidanceMarkers:(NSArray<NSDictionary *> *)markers {
    if (self.guidanceAnnotations.count) [self.map removeAnnotations:self.guidanceAnnotations];
    self.guidanceAnnotations = [self annotationsForMarkers:markers];
    if (self.guidanceAnnotations.count) [self.map addAnnotations:self.guidanceAnnotations];
}

- (void)displayCameraMarkers:(NSArray<NSDictionary *> *)markers {
    if (self.cameraAnnotations.count) [self.map removeAnnotations:self.cameraAnnotations];
    self.cameraAnnotations = [self annotationsForMarkers:markers];
    if (self.cameraAnnotations.count) [self.map addAnnotations:self.cameraAnnotations];
}

- (void)displayFence:(NSArray<NSArray<NSDictionary *> *> *)edges {
    if ([self.fenceData isEqualToArray:edges]) return;
    self.fenceData = [edges copy];
    if (self.fenceLines) [self.map removeOverlays:self.fenceLines];
    NSMutableArray *lines = [NSMutableArray array];
    for (NSArray<NSDictionary *> *edge in edges) {
        if (edge.count < 2) continue;
        CLLocationCoordinate2D coordinates[2] = {[self coordinate:edge[0]], [self coordinate:edge[1]]};
        [lines addObject:[QPolyline polylineWithCoordinates:coordinates count:2]];
    }
    self.fenceLines = lines;
    [self.map addOverlays:lines];
}

- (void)displayRoute:(NSArray<NSDictionary *> *)path trafficColors:(NSArray<UIColor *> *)trafficColors fitRoute:(BOOL)shouldFit {
    BOOL routeChanged = ![self.routePathData isEqualToArray:path];
    BOOL colorsChanged = ![self.routeTrafficColors isEqualToArray:trafficColors];
    if (shouldFit) {
        self.needsRouteFit = path.count > 1 && !self.headingUp;
        if (self.needsRouteFit) [self setNeedsLayout];
    }
    if (!routeChanged && !colorsChanged) return;
    self.routeTrafficColors = trafficColors;
    if (!routeChanged) {
        if (colorsChanged && self.routeLine) {
            QTexturePolylineView *view = (QTexturePolylineView *)[self.map viewForOverlay:self.routeLine];
            view.segmentColor = [self routeColors];
        }
        return;
    }
    self.routePathData = [path copy];
    if (self.routeLine) [self.map removeOverlay:self.routeLine];
    if (self.endpointAnnotations.count) [self.map removeAnnotations:self.endpointAnnotations];
    self.routeLine = nil;
    NSMutableArray *markers = [NSMutableArray arrayWithCapacity:2];
    if (path.count > 1) {
        NSMutableData *data = [NSMutableData dataWithLength:path.count * sizeof(CLLocationCoordinate2D)];
        CLLocationCoordinate2D *coordinates = data.mutableBytes;
        for (NSUInteger i = 0; i < path.count; i++) coordinates[i] = [self coordinate:path[i]];
        self.routeLine = [QPolyline polylineWithCoordinates:coordinates count:path.count];
        [self.map addOverlay:self.routeLine];
        QPointAnnotation *start = [QPointAnnotation new];
        start.title = @"驾车起点"; start.coordinate = coordinates[0];
        QPointAnnotation *end = [QPointAnnotation new];
        end.title = @"驾车终点"; end.coordinate = coordinates[path.count - 1];
        [markers addObjectsFromArray:@[start, end]];
    }
    self.endpointAnnotations = markers;
    [self.map addAnnotations:markers];

}

- (void)setCameraInsets:(UIEdgeInsets)cameraInsets {
    if (UIEdgeInsetsEqualToEdgeInsets(_cameraInsets, cameraInsets)) return;
    _cameraInsets = cameraInsets;
    self.cameraInsetsChanged = YES;
    [self setNeedsLayout];
}

- (void)updateCameraAnchor {
    if (CGRectIsEmpty(self.bounds)) return;
    CGPoint anchor = CGPointMake(0.5, 0.5);
    if (self.headingUp) {
        CGRect visible = UIEdgeInsetsInsetRect(self.bounds, self.cameraInsets);
        if (CGRectIsEmpty(visible)) return;
        anchor = CGPointMake(CGRectGetMidX(visible) / CGRectGetWidth(self.bounds),
                             (CGRectGetMinY(visible) + CGRectGetHeight(visible) * 0.72) / CGRectGetHeight(self.bounds));
    }
    [self.map setCenterOffsetV2:anchor animated:NO];
}

- (void)layoutSubviews {
    [super layoutSubviews];
    if (CGRectIsEmpty(self.bounds)) return;
    BOOL resized = self.cameraInsetsChanged || !CGSizeEqualToSize(self.lastViewportSize, self.bounds.size);
    self.cameraInsetsChanged = NO;
    self.lastViewportSize = self.bounds.size;
    if (resized) {
        UIEdgeInsets insets = self.cameraInsets;
        [self.map setLogoMargin:CGPointMake(insets.right + 8, insets.bottom + 7) anchor:QMapLogoAnchorRightBottom];
        self.map.scaleOrigin = CGPointMake(insets.left + 10, CGRectGetHeight(self.bounds) - insets.bottom - 26);
        if (!self.userPanned) [self updateCameraAnchor];
    }
    if (!self.headingUp && (self.needsRouteFit || (resized && !self.userPanned))) {
        self.needsRouteFit = NO;
        [self fitRoute];
    } else if (resized && self.headingUp && self.followRequested && !self.userPanned && self.hasFollowCenter) {
        [self.map setCenterCoordinate:self.lastFollowCenter animated:NO];
    }
}

- (void)fitRoute {
    if (!self.routeLine || CGRectIsEmpty(self.bounds)) return;
    UIEdgeInsets padding = self.cameraInsets;
    CGRect visible = UIEdgeInsetsInsetRect(self.bounds, padding);
    if (CGRectIsEmpty(visible)) return;
    CGFloat dx = MIN(35, CGRectGetWidth(visible) / 4);
    CGFloat dy = MIN(42, CGRectGetHeight(visible) / 4);
    padding.left += dx;
    padding.right += dx;
    padding.top += dy;
    padding.bottom += dy;
    [self.map setVisibleMapRect:self.routeLine.boundingMapRect edgePadding:padding animated:NO];
}

- (void)setDrivingView:(BOOL)enabled {
    if (self.headingUp == enabled) return;
    self.headingUp = enabled;
    [self resumeFollowing];
    [self.map setOverlooking:enabled ? 35 : 0 animated:NO];
    if (!enabled) {
        [self.map setRotation:0 animated:NO];
        [self fitRoute];
    }
}

- (void)setTrafficVisible:(BOOL)visible {
    if (self.map.showsTraffic != visible) self.map.showsTraffic = visible;
}

- (void)setDarkMap:(BOOL)enabled {
    QMapType type = enabled ? QMapTypeDark : QMapTypeStandard;
    if (self.map.mapType != type) self.map.mapType = type;
}

- (void)moveMarker:(CLLocationCoordinate2D)coordinate heading:(double)heading follow:(BOOL)follow {
    self.heading = heading;
    BOOL hasMarker = self.vehicle != nil;
    if (!hasMarker) self.vehicle = [QPointAnnotation new];
    self.vehicle.coordinate = coordinate;
    if (!hasMarker) [self.map addAnnotation:self.vehicle];
    if (follow && !self.followRequested) self.userPanned = NO;
    if (follow && !self.userPanned) {
        BOOL resuming = !self.followRequested;
        if (resuming) self.map.zoomLevel = self.headingUp ? 17.5 : 16;
        if (self.headingUp && isfinite(heading)) {
            double delta = remainder(heading - self.followHeading, 2 * M_PI);
            if (!self.hasFollowHeading || resuming || fabs(delta) >= 4 * M_PI / 180) {
                self.followHeading = !self.hasFollowHeading || resuming ? heading : self.followHeading + delta * 0.65;
                self.hasFollowHeading = YES;
                double rotation = fmod(720 - fmod(self.followHeading * 180 / M_PI, 360), 360);
                [self.map setRotation:rotation animated:NO];
            }
        }
        double latitudeScale = 111195;
        double longitudeScale = latitudeScale * cos(coordinate.latitude * M_PI / 180);
        double displacement = hypot((coordinate.latitude - self.lastFollowCenter.latitude) * latitudeScale,
                                    (coordinate.longitude - self.lastFollowCenter.longitude) * longitudeScale);
        if (!self.hasFollowCenter || resuming || displacement >= 1.5) {
            self.lastFollowCenter = coordinate;
            self.hasFollowCenter = YES;
            [self.map setCenterCoordinate:coordinate animated:NO];
        }
    }
    self.followRequested = follow;
    [self updateVehicleView:[self.map viewForAnnotation:self.vehicle]];
}

- (void)resumeFollowing {
    self.followRequested = NO;
    self.userPanned = NO;
    [self updateCameraAnchor];
    self.hasFollowCenter = NO;
    self.hasFollowHeading = NO;
}

- (void)hideMarker {
    if (self.vehicle) [self.map removeAnnotation:self.vehicle];
    self.vehicle = nil;
    self.followRequested = NO;
}

- (void)updateVehicleView:(QAnnotationView *)view {
    UIImageView *arrow = (UIImageView *)[view viewWithTag:42];
    UIView *dot = [view viewWithTag:43];
    BOOL directional = isfinite(self.heading);
    arrow.hidden = !directional;
    dot.hidden = directional;
    if (directional) {
        CLLocationCoordinate2D origin = self.vehicle.coordinate;
        double longitudeScale = fmax(0.1, cos(origin.latitude * M_PI / 180));
        CLLocationCoordinate2D ahead = CLLocationCoordinate2DMake(
            origin.latitude + cos(self.heading) * 0.0003,
            origin.longitude + sin(self.heading) * 0.0003 / longitudeScale
        );
        CGPoint start = [self.map convertCoordinate:origin toPointToView:self.map];
        CGPoint end = [self.map convertCoordinate:ahead toPointToView:self.map];
        double dx = end.x - start.x, dy = end.y - start.y;
        double rotation = isfinite(dx) && isfinite(dy) && hypot(dx, dy) > 0.01
            ? atan2(dx, -dy)
            : self.heading + self.map.rotation * M_PI / 180;
        arrow.transform = CGAffineTransformMakeRotation(rotation);
    }
}

- (QAnnotationView *)mapView:(QMapView *)mapView viewForAnnotation:(id<QAnnotation>)annotation {
    if (annotation == self.vehicle) {
        QAnnotationView *view = [[QAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
        view.bounds = CGRectMake(0, 0, 38, 38);
        UIImageView *arrow = [[UIImageView alloc] initWithFrame:view.bounds];
        arrow.tag = 42;
        arrow.image = [UIImage systemImageNamed:@"location.north.fill"];
        arrow.contentMode = UIViewContentModeCenter;
        arrow.preferredSymbolConfiguration = [UIImageSymbolConfiguration configurationWithPointSize:23 weight:UIImageSymbolWeightBold];
        arrow.tintColor = [UIColor.whiteColor colorWithAlphaComponent:0.8];
        arrow.backgroundColor = [UIColor.systemBlueColor colorWithAlphaComponent:0.65];
        arrow.layer.cornerRadius = 19;
        arrow.layer.borderWidth = 2;
        arrow.layer.borderColor = UIColor.whiteColor.CGColor;
        [view addSubview:arrow];
        UIView *dot = [[UIView alloc] initWithFrame:CGRectMake(10, 10, 18, 18)];
        dot.tag = 43;
        dot.backgroundColor = UIColor.systemBlueColor;
        dot.layer.cornerRadius = 9;
        dot.layer.borderWidth = 2;
        dot.layer.borderColor = UIColor.whiteColor.CGColor;
        [view addSubview:dot];
        [self updateVehicleView:view];
        return view;
    }
    if ([annotation isKindOfClass:GuidanceAnnotation.class]) {
        GuidanceAnnotation *guidance = (GuidanceAnnotation *)annotation;
        QAnnotationView *view = [[QAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
        BOOL review = [guidance.symbol isEqualToString:@"camera.fill"];
        BOOL needsAvoidance = [guidance.symbol isEqualToString:@"exclamationmark.triangle.fill"];
        CGFloat diameter = (review || needsAvoidance) ? 20 : 28;
        view.bounds = CGRectMake(0, 0, diameter, diameter);
        view.canShowCallout = YES;
        view.accessibilityLabel = guidance.title;
        view.isAccessibilityElement = YES;
        view.backgroundColor = [UIColor colorWithRed:0.06 green:0.16 blue:0.30 alpha:1];
        if (review) view.backgroundColor = UIColor.systemRedColor;
        if (guidance.pointID.length) {
            NSString *identifier = guidance.pointID;
            __weak typeof(self) weakSelf = self;
            UIButton *target = [UIButton buttonWithType:UIButtonTypeCustom];
            target.frame = view.bounds;
            [target addAction:[UIAction actionWithHandler:^(UIAction *action) {
                void (^show)(NSString *) = weakSelf.onReviewPoint;
                if (show) show(identifier);
            }] forControlEvents:UIControlEventTouchUpInside];
            view.isAccessibilityElement = NO;
            target.accessibilityLabel = [guidance.title stringByAppendingString:@" 车友评论"];
            [view addSubview:target];
        }
        if (needsAvoidance) view.backgroundColor = UIColor.systemRedColor;
        view.layer.cornerRadius = (review || needsAvoidance) ? diameter / 2 : 9;
        view.layer.borderWidth = 1.5;
        view.layer.borderColor = UIColor.whiteColor.CGColor;
        if (guidance.symbol.length) {
            UIImageView *arrow = [[UIImageView alloc] initWithFrame:view.bounds];
            arrow.image = [UIImage systemImageNamed:guidance.symbol];
            arrow.preferredSymbolConfiguration = [UIImageSymbolConfiguration configurationWithPointSize:((review || needsAvoidance) ? 10 : 14) weight:UIImageSymbolWeightBold];
            arrow.contentMode = UIViewContentModeCenter;
            arrow.tintColor = UIColor.whiteColor;
            [view addSubview:arrow];
        } else {
            NSArray<UIColor *> *colors = @[UIColor.systemRedColor, UIColor.systemYellowColor, UIColor.systemGreenColor];
            for (NSUInteger index = 0; index < colors.count; index++) {
                UIView *light = [[UIView alloc] initWithFrame:CGRectMake(11.5, 5.5 + index * 6, 5, 5)];
                light.backgroundColor = colors[index];
                light.layer.cornerRadius = 2.5;
                [view addSubview:light];
            }
        }
        return view;
    }
    QPinAnnotationView *marker = [[QPinAnnotationView alloc] initWithAnnotation:annotation reuseIdentifier:nil];
    marker.canShowCallout = YES;
    if ([annotation.title isEqualToString:@"驾车起点"]) marker.pinColor = QPinAnnotationColorGreen;
    else if ([annotation.subtitle isEqualToString:@"供复核"]) marker.pinColor = QPinAnnotationColorPurple;
    return marker;
}

- (QOverlayView *)mapView:(QMapView *)mapView viewForOverlay:(id<QOverlay>)overlay {
    if ([self.fenceLines containsObject:overlay]) {
        QPolylineView *boundary = [[QPolylineView alloc] initWithPolyline:(QPolyline *)overlay];
        boundary.strokeColor = UIColor.systemOrangeColor;
        boundary.lineWidth = 3;
        return boundary;
    }
    if (overlay != self.routeLine) return nil;
    QTexturePolylineView *line = [[QTexturePolylineView alloc] initWithPolyline:self.routeLine];
    line.lineWidth = 11;
    line.drawType = QTextureLineDrawType_ColorLine;
    line.segmentColor = [self routeColors];
    line.drawSymbol = YES;
    line.symbolGap = 42;
    return line;
}

- (NSArray<QSegmentColor *> *)routeColors {
    NSUInteger edgeCount = self.routePathData.count > 0 ? self.routePathData.count - 1 : 0;
    NSArray<UIColor *> *colors = self.routeTrafficColors;
    UIColor *defaultColor = [UIColor.systemBlueColor colorWithAlphaComponent:0.65];
    NSMutableArray<QSegmentColor *> *segments = [NSMutableArray array];
    BOOL hasTraffic = colors.count == edgeCount;
    for (NSUInteger start = 0; start < edgeCount;) {
        UIColor *color = hasTraffic ? colors[start] : defaultColor;
        NSUInteger end = hasTraffic ? start + 1 : edgeCount;
        while (end < edgeCount && [color isEqual:colors[end]]) end++;
        QSegmentColor *segment = [QSegmentColor new];
        segment.color = color;
        segment.borderColor = color;
        segment.startIndex = (int)start;
        segment.endIndex = (int)end;
        [segments addObject:segment];
        start = end;
    }
    return segments;
}

- (void)mapViewFirstRenderDidComplete:(QMapView *)mapView {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (self.map != mapView || self.reportedReady) return;
        self.reportedReady = YES;
        if (!self.headingUp && !self.followRequested) [self fitRoute];
        if (self.onReady) self.onReady();
    });
}

- (void)mapViewAuthentication:(QMapView *)mapView didFailWithError:(NSError *)error {
    if (self.onFailure) self.onFailure([NSString stringWithFormat:@"腾讯地图鉴权失败（%ld），请检查 iOS Key。", (long)error.code]);
}

- (void)mapViewDidFailLoadingMap:(QMapView *)mapView withError:(NSError *)error {
    if (self.onFailure) self.onFailure([NSString stringWithFormat:@"腾讯地图加载失败（%ld）。", (long)error.code]);
}

- (void)mapView:(QMapView *)mapView didTapAtCoordinate:(CLLocationCoordinate2D)coordinate {
    if (self.onMapTap) self.onMapTap();
}

- (void)mapView:(QMapView *)mapView didTapAnnotation:(id<QAnnotation>)annotation {
    if (annotation == self.vehicle && self.onMapTap) self.onMapTap();
}

- (void)mapView:(QMapView *)mapView regionWillChangeAnimated:(BOOL)animated gesture:(BOOL)gesture {
    if (gesture) [self suspendFollowingForGesture];
}

- (void)mapView:(QMapView *)mapView regionDidChangeAnimated:(BOOL)animated {
    if (self.vehicle) [self updateVehicleView:[mapView viewForAnnotation:self.vehicle]];
}

- (void)suspendFollowingForGesture {
    if (self.userPanned) return;
    self.userPanned = YES;
    if (self.onCameraGesture) self.onCameraGesture();
}
@end
